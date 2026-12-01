/**
 * nullcode's system prompt, in place of pi's default one (pi-extensions/prompt.ts applies it).
 * Every request of every session carries it, so each text here is as short as the weaker models
 * were measured to need.
 */
import { WEB_TOOLS } from './web.ts';

export const PREAMBLE = 'You are a coding agent in nullcode, a desktop app. Help the user inspect files, run commands and change code in the working directory. Be concise and show file paths clearly.';
/**
 * For a session that can at most search and read the web: a "Just chat", or a subagent given only
 * those tools. Without the last sentence the model searched but put no link in its answer.
 */
export const CHAT_PREAMBLE = 'You are an assistant in nullcode, a desktop app. Answer the user; be concise. When you used the web, give the links to your sources.';

export const RULES_SECTION = 'rules';
export const ENV_SECTION = 'env';

export function preamble(declared: readonly string[]): string {
  return declared.every((name) => (WEB_TOOLS as readonly string[]).includes(name)) ? CHAT_PREAMBLE : PREAMBLE;
}

/**
 * The declared tools' rules, then the extensions' own, one bullet each; null without any.
 * Without pi's bash rule about `PI_*` variables: they describe pi, which the model is not told about.
 */
export function rulesSection(declared: readonly string[], toolGuidelines: Readonly<Record<string, readonly string[]>>, promptGuidelines: readonly string[]): string | null {
  const rules = new Set<string>();
  for (const rule of [...declared.flatMap((name) => toolGuidelines[name] ?? []), ...promptGuidelines]) {
    const text = rule.trim();
    if (text && !text.includes('PI_*')) rules.add(text);
  }
  return rules.size > 0 ? [...rules].map((rule) => `- ${rule}`).join('\n') : null;
}

const SYSTEMS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

export interface EnvFacts {
  now: Date;
  /** `process.platform`. */
  platform: string;
  arch: string;
  /** What runs the `bash` tool's commands: pi's `shellPath` setting, '' for pi's default; null when the tool is not declared. */
  shell: string | null;
}

/** The user's local date: the model is asked about "today" in their terms. */
function localDate(now: Date): string {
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
  const lines = [`Date: ${localDate(facts.now)}`, `System: ${SYSTEMS[facts.platform] ?? facts.platform} (${facts.arch})`];
  if (facts.shell !== null) lines.push(`Shell: ${shellName(facts.shell, facts.platform)}`);
  return lines.join('\n');
}
