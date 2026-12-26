/**
 * The system prompt of every nullcode session and subagent: nullcode's own preamble, rules and
 * `env` section in place of pi's default prompt (src/shared/prompt.ts), the output rule, and the
 * rule that sends the model to the codemode namespaces (src/shared/tool-namespaces.ts).
 *
 * The tool list and the system prompt are the prefix of every request, and most models take a
 * change of either as a full prompt cache miss: pi then replays the whole prompt in front of the
 * history. Nothing here changes during a session: the declared tools are fixed, and what changes
 * by itself, the date, reaches the model as a message after the history instead.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { DATE_MESSAGE, dateMessage, ENV_SECTION, envSection, localDate, preamble, RULES_SECTION, rulesSection } from '../../src/shared/prompt.ts';
import { CODEMODE_TOOL, NAMESPACE_RULE, OUTPUT_RULE } from '../../src/shared/tool-namespaces.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { projectFiles } from '../../src/main/project-files.ts';
import { requireEnv } from './env.ts';

/** @param subagent The session is a subagent's: its replies go to the agent that started it. */
export function createPrompt(subagent: boolean): (pi: ExtensionAPI) => void {
  return (pi) => install(pi, subagent);
}

export default createPrompt(false);

/** As pi's first prompt waits for MCP servers whose tools are declared (pi 1.11.0). */
const CONNECT_WAIT_MS = 10_000;

function install(pi: ExtensionAPI, subagent: boolean): void {
  /** Connects waited for already: a server that never connects delays one prompt, not every one. */
  const waited = new WeakSet<Promise<unknown>>();

  // This extension loads last of our package (`pi.extensions` in pi-package/package.json), so the
  // rules include what its other extensions' handlers added. pi's codemode and MCP extensions run
  // after it (src/main/pi/launch.ts) and write only sections of their own.
  pi.on('before_agent_start', async (event, ctx) => {
    // A connecting MCP server is listed as such in pi's `codemode` section, whose line then changes
    // once it is there. Waiting here, before that section is written, keeps the first prompt's line;
    // a server that connects, reconnects or fails later still changes it.
    const pending = pi.getPendingNamespaces().map(({ ready }) => ready).filter((ready) => !waited.has(ready));
    if (pending.length > 0) {
      for (const ready of pending) waited.add(ready);
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise((resolve) => { timer = setTimeout(resolve, CONNECT_WAIT_MS); });
      await Promise.race([Promise.allSettled(pending), limit]);
      clearTimeout(timer);
    }

    const options = event.systemPromptOptions;
    const files = projectFiles(ctx.cwd, requireEnv('PI_CODING_AGENT_DIR'));
    options.contextFiles = options.contextFiles.filter((file) => files.context(file.path));
    options.skills = options.skills.filter((skill) => files.skill(skill.filePath));
    // A subagent given only the web tools has neither, and nothing to keep out.
    if (options.selectedTools.includes('bash') || options.selectedTools.includes('read')) options.promptGuidelines.push(OUTPUT_RULE);
    if (options.selectedTools.includes(CODEMODE_TOOL)) options.promptGuidelines.push(NAMESPACE_RULE);

    const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
    // With a custom prompt pi renders no tool list, rules or docs of its own (pi 1.11.0
    // `buildSystemPromptSections`). A SYSTEM.md of the user's stays the preamble.
    options.customPrompt ||= preamble(declared, subagent);
    const rules = rulesSection(declared, options.toolGuidelines, options.promptGuidelines);
    if (rules) options.sections[RULES_SECTION] = rules;
    else delete options.sections[RULES_SECTION];
    options.sections[ENV_SECTION] = envSection({ platform: process.platform, arch: process.arch, shell: declared.includes('bash') ? (pi.getSettings().shellPath ?? '') : null });

    // The date the model was last told on this branch; a compaction summary may have dropped it.
    let told: string | null = null;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === 'compaction') told = null;
      else if (entry.type === 'custom_message' && entry.customType === DATE_MESSAGE && isRecord(entry.details) && typeof entry.details['date'] === 'string') told = entry.details['date'];
    }
    const today = localDate(new Date());
    if (told === today) return undefined;
    return { message: { customType: DATE_MESSAGE, content: dateMessage(today), display: false, details: { date: today } } };
  });
}
