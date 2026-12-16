/**
 * The system prompt of every nullcode session and subagent: nullcode's own preamble, rules and
 * `env` section in place of pi's default prompt (src/shared/prompt.ts), the output rule, and the
 * `more_tools` section that names the tool groups pi's `tool_search` declares on demand
 * (src/shared/more-tools.ts).
 *
 * Which groups are declared is not kept here: it is pi's active tool set, which pi records in the
 * transcript and restores for a resumed, forked or cloned session.
 *
 * The section stays as the session first got it, whatever is loaded later: the tool list and the
 * system prompt are the prefix of every request, and each change of it is a prompt cache miss, so a
 * load costs two: the group's declarations, and its rules joining the `rules` section with the next
 * user message. The section is read back from the transcript, so a restart does not change it
 * either; only a group that a setting made available later is added.
 *
 * The section exists because `tool_search` alone would leave the model searching for tools it was
 * never told about. MCP servers are named by pi's own `mcp_servers` section.
 */
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionContext, NormalizedBuildSystemPromptOptions } from '@earendil-works/pi-coding-agent';
import { ENV_SECTION, envSection, preamble, RULES_SECTION, rulesSection } from '../../src/shared/prompt.ts';
import { CODEMODE_TOOL, groupsToLoad, MORE_TOOLS_SECTION, moreToolsSection, OUTPUT_RULE, TOOL_GROUPS, TOOL_SEARCH, type ToolGroup } from '../../src/shared/more-tools.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { isPathInside, samePath } from '../../src/main/fs-util.ts';
import { requireEnv } from './env.ts';

/** The groups the session's `more_tools` section names, as its transcript has it. */
function offeredBefore(ctx: ExtensionContext): ToolGroup[] {
  let section: string | null = null;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'message' || entry.message.role !== 'system') continue;
    const recorded = entry.message.sections?.[MORE_TOOLS_SECTION];
    if (recorded !== undefined) section = recorded;
  }
  return TOOL_GROUPS.filter((group) => section?.includes(`\n- ${group.name}: `));
}

/**
 * The top of the repository `cwd` is in, else `cwd`. A home folder kept in git does not count: it
 * would make every folder in it part of one project.
 */
function projectRoot(cwd: string): string {
  const home = realpathSync(os.homedir());
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (dir !== cwd && samePath(dir, home)) return cwd;
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return cwd;
  }
}

const SHARED_SKILLS = /[\\/]\.agents[\\/]skills[\\/]/;

/**
 * Leaves out the context files and skills of folders above the project. pi reads AGENTS.md in all of
 * them, the home folder included, and, outside a repository, their `.agents/skills`; it has no
 * setting for either. A skill the project's own settings name elsewhere stays.
 */
function keepProjectFiles(options: NormalizedBuildSystemPromptOptions, cwd: string): void {
  const roots = [projectRoot(cwd), requireEnv('PI_CODING_AGENT_DIR')];
  const own = (file: string) => roots.some((root) => isPathInside(root, file));
  options.contextFiles = options.contextFiles.filter((file) => own(file.path));
  options.skills = options.skills.filter((skill) => own(skill.filePath) || !SHARED_SKILLS.test(skill.filePath));
}

/** @param subagent The session is a subagent's: its replies go to the agent that started it. */
export function createPrompt(subagent: boolean): (pi: ExtensionAPI) => void {
  return (pi) => install(pi, subagent);
}

export default createPrompt(false);

function install(pi: ExtensionAPI, subagent: boolean): void {
  /** The `more_tools` section with `tool_search` declared, or the tools themselves where the model cannot search. */
  function offerMoreTools(options: NormalizedBuildSystemPromptOptions, ctx: ExtensionContext): void {
    const registered = pi.getAllTools().map((tool) => tool.name);
    const active = pi.getActiveTools();
    const before = offeredBefore(ctx);
    // Codemode alone is declared in its `only` mode, so `tool_search` cannot be: a script calls a
    // `deferred` tool without declaring it. Codemode hides only `direct` tools (pi 1.10.0
    // `prepareLoadout`), so one a session found in another mode and restores, and `tool_search`
    // itself, are taken out.
    if (active.includes(CODEMODE_TOOL) && pi.getSettings().codemode?.mode === 'only') {
      const groups = TOOL_GROUPS.filter((group) => before.includes(group) || group.tools.every((name) => registered.includes(name)));
      if (groups.length === 0) return;
      const grouped = [TOOL_SEARCH, ...groups.flatMap((group) => group.tools)];
      if (active.some((name) => grouped.includes(name))) {
        options.selectedTools = options.selectedTools.filter((name) => !grouped.includes(name));
        pi.setActiveTools(active.filter((name) => !grouped.includes(name)));
      }
      options.sections[MORE_TOOLS_SECTION] = moreToolsSection(groups, true);
      return;
    }
    const toLoad = groupsToLoad(registered, active);
    const groups = TOOL_GROUPS.filter((group) => before.includes(group) || toLoad.includes(group));
    if (groups.length === 0) return;
    if (!registered.includes(TOOL_SEARCH)) return;
    if (!active.includes(TOOL_SEARCH)) {
      options.selectedTools = [...active, TOOL_SEARCH];
      pi.setActiveTools(options.selectedTools);
    }
    options.sections[MORE_TOOLS_SECTION] = moreToolsSection(groups);
  }

  // The `rules` section is fixed for the run (see the handler below), so the rules of the tools
  // `tool_search` declared come with its result once.
  pi.on('tool_result', (event) => {
    if (event.toolName !== TOOL_SEARCH || event.isError || !isRecord(event.details) || !Array.isArray(event.details['loaded'])) return undefined;
    const loaded = event.details['loaded'].filter((name): name is string => typeof name === 'string');
    const guidelines = Object.fromEntries(pi.getAllTools().filter((tool) => loaded.includes(tool.name)).map((tool) => [tool.name, tool.promptGuidelines ?? []]));
    const rules = rulesSection(loaded, guidelines, []);
    if (!rules) return undefined;
    return { content: [...event.content, { type: 'text' as const, text: `Rules for them:\n${rules}` }] };
  });

  // This extension loads last (`pi.extensions` in pi-package/package.json), so the rules include
  // what the other extensions' handlers added.
  pi.on('before_agent_start', (event, ctx) => {
    const options = event.systemPromptOptions;
    keepProjectFiles(options, ctx.cwd);
    // A subagent given only the web tools has neither, and nothing to keep out.
    if (options.selectedTools.includes('bash') || options.selectedTools.includes('read')) options.promptGuidelines.push(OUTPUT_RULE);
    offerMoreTools(options, ctx);

    const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
    // With a custom prompt pi renders no tool list, rules or docs of its own (pi 1.10.0
    // `buildSystemPromptSections`). A SYSTEM.md of the user's stays the preamble.
    options.customPrompt ||= preamble(declared, subagent);
    // Built once per run: pi re-renders the prompt between turns from a copy of these options, so
    // the rules of a tool `tool_search` declares join the section with the next user message.
    const rules = rulesSection(declared, options.toolGuidelines, options.promptGuidelines);
    if (rules) options.sections[RULES_SECTION] = rules;
    else delete options.sections[RULES_SECTION];
    // Last, and the only text that changes by itself (the date): what precedes it stays a cacheable
    // prefix. pi sends a changed section as a patch, so a session open past midnight is told the new date.
    delete options.sections[ENV_SECTION];
    options.sections[ENV_SECTION] = envSection({ now: new Date(), platform: process.platform, arch: process.arch, shell: declared.includes('bash') ? (pi.getSettings().shellPath ?? '') : null });
  });
}
