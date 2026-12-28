/**
 * nullcode's system prompt, in place of pi's default one (pi-package/extensions/prompt.ts applies it).
 * Every request of every session carries it, so each text here is as short as the weaker models
 * were measured to need.
 */
import { WEB_TOOLS } from './web.ts';

const ROLE = 'You are a coding agent in nullcode, a desktop app. Help the user inspect files, run commands and change code in the working directory.';
/**
 * For a top-level project session, whose replies go to the user. The reply-style sentences were
 * measured together (without "After doing work…" reports lost content; a higher ceiling gave
 * longer replies for no gain): change the wording only with a new measurement.
 */
export const PREAMBLE = [
  ROLE,
  'When you reply to the user, give the shortest reply that fully answers.',
  'If there is something important the user did not ask about but needs to know, add it in one sentence.',
  'When the answer is a word, a number, a path or one line, reply with only that.',
  'Otherwise start with the answer or the result itself and stay under about 120 words: that is a ceiling, not a target.',
  'After doing work, say what you changed and where, whether you checked it and how, and anything left undone; do not retell the steps.',
  'Between tool calls write nothing unless the user needs to know it now.',
  'When the user asks for a length, a format or more detail, follow that instead.',
  'Use plain words and complete sentences.',
  'This limits what you write to the user only, not how much you read, run or check.',
].join(' ');
/** A subagent's final reply is all its caller sees of the work, and the word ceiling above was not measured for it. */
export const SUBAGENT_PREAMBLE = `${ROLE} Be concise and show file paths clearly.`;
/**
 * For a subagent given at most the web tools. Each sentence fixes a failure measured on sessions
 * with only those tools (a bare word limit was taken as a target, "add nothing that was not asked"
 * dropped useful warnings, searches came without links): change the wording only with a new
 * measurement.
 */
export const WEB_PREAMBLE = [
  'You are an assistant in nullcode, a desktop app.',
  'Give the shortest reply that fully answers the question.',
  'If there is something important the user did not ask about but needs to know, add it in one sentence.',
  'When the answer is a word, a number or one line, reply with only that: asked for the capital of France, reply "Paris".',
  'Otherwise start with the answer itself and stay under about 200 words: that is a ceiling, not a target.',
  'If the topic needs more, give the essentials and say in one line what you left out.',
  'When the user asks for a length, a format or more detail, follow that instead.',
  'Use plain words and complete sentences; explain an abbreviation or a technical term in a few words only where the answer cannot be understood without it.',
  'When you used the web, give the links to your sources.',
].join(' ');

export const RULES_SECTION = 'rules';
export const ENV_SECTION = 'env';

export function preamble(declared: readonly string[], subagent: boolean): string {
  if (!subagent) return PREAMBLE;
  return declared.every((name) => (WEB_TOOLS as readonly string[]).includes(name)) ? WEB_PREAMBLE : SUBAGENT_PREAMBLE;
}

/** pi's own first rule (pi 1.11.0 `buildRules`), which its prompt adds when no file tool but bash is declared. */
export const BASH_RULE = 'Use bash for file operations like ls, rg, find';

/**
 * pi's rules left out (pi 1.11.0): the one about `PI_*` variables describes pi, which the model is not
 * told about; edit's `oldText` rule repeats what edit's own description and parameters say.
 */
function omitted(rule: string): boolean {
  return rule.includes('PI_*') || rule.startsWith('Each edits[].oldText must');
}

/** The declared tools' rules, then the extensions' own, one bullet each; null without any. */
export function rulesSection(declared: readonly string[], toolGuidelines: Readonly<Record<string, readonly string[]>>, promptGuidelines: readonly string[]): string | null {
  const rules = new Set<string>();
  const bashOnly = declared.includes('bash') && !declared.some((name) => name === 'grep' || name === 'find' || name === 'ls');
  for (const rule of [...(bashOnly ? [BASH_RULE] : []), ...declared.flatMap((name) => toolGuidelines[name] ?? []), ...promptGuidelines]) {
    const text = rule.trim();
    if (text && !omitted(text)) rules.add(text);
  }
  return rules.size > 0 ? [...rules].map((rule) => `- ${rule}`).join('\n') : null;
}

const SYSTEMS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export interface EnvFacts {
  /** `process.platform`. */
  platform: string;
  arch: string;
  /** What runs the `bash` tool's commands: pi's `shellPath` setting, '' for pi's default; null when the tool is not declared. */
  shell: string | null;
}

/** The user's local date: the model is asked about "today" in their terms. */
export function localDate(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

function shellName(shell: string, platform: string): string {
  // Either separator: a Windows path must be read the same wherever a test runs.
  const name = shell.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');
  // pi's default: Git Bash on Windows, bash elsewhere. Named so on Windows because the model
  // otherwise writes cmd or PowerShell syntax there.
  if (platform === 'win32') return !name || name.toLowerCase() === 'bash' ? 'Git Bash' : name;
  return name || 'bash';
}

export function envSection(facts: EnvFacts): string {
  const lines = [`System: ${SYSTEMS[facts.platform] ?? facts.platform} (${facts.arch})`];
  if (facts.shell !== null) lines.push(`Shell: ${shellName(facts.shell, facts.platform)}`);
  return lines.join('\n');
}

/**
 * `customType` of the message that tells the model the date, at a session's first run and the first
 * run of each new day: in the `env` section it would change the prompt, a cache miss.
 */
export const DATE_MESSAGE = 'nc-date';

/** Starts a message the app writes into the conversation, which the model gets in the user's role. */
export const AUTO_NOTE = 'Automatic note, not from the user; do not mention it.';

export function dateMessage(date: string): string {
  return `${AUTO_NOTE} Today is ${date}.`;
}
