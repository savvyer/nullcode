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

function install(pi: ExtensionAPI, subagent: boolean): void {
  // This extension loads last (`pi.extensions` in pi-package/package.json), so the rules include
  // what the other extensions' handlers added.
  pi.on('before_agent_start', (event, ctx) => {
    const options = event.systemPromptOptions;
    const files = projectFiles(ctx.cwd, requireEnv('PI_CODING_AGENT_DIR'));
    options.contextFiles = options.contextFiles.filter((file) => files.context(file.path));
    options.skills = options.skills.filter((skill) => files.skill(skill.filePath));
    // A subagent given only the web tools has neither, and nothing to keep out.
    if (options.selectedTools.includes('bash') || options.selectedTools.includes('read')) options.promptGuidelines.push(OUTPUT_RULE);
    if (options.selectedTools.includes(CODEMODE_TOOL)) options.promptGuidelines.push(NAMESPACE_RULE);

    const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
    // With a custom prompt pi renders no tool list, rules or docs of its own (pi 1.10.0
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
