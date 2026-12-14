/**
 * Tools the model gets on demand (pi-package/extensions/prompt.ts): a group's declarations cost every
 * request of every session, so its tools are registered `deferred` and declared only after the model
 * finds them with pi's `tool_search`.
 */
import { SUBAGENT_TOOLS } from './subagents.ts';

export const TOOL_SEARCH = 'tool_search';
/** Tag of the system-prompt section that names the groups not declared yet. */
export const MORE_TOOLS_SECTION = 'more_tools';
export const CODEMODE_TOOL = 'codemode';

export interface ToolGroup {
  /** What the model searches for. */
  name: string;
  /** Registered `deferred`; a group whose tools are not all registered is not offered. */
  tools: readonly string[];
  /** One sentence for the section: what the group is for and when to load it. */
  hint: string;
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  { name: 'subagents', tools: SUBAGENT_TOOLS, hint: 'delegate a self-contained task to an agent with a fresh context that returns only its final reply; also whenever the user asks for a subagent.' },
];

/** The groups still to declare: every tool registered, not all of them active. */
export function groupsToLoad(registered: readonly string[], active: readonly string[]): ToolGroup[] {
  return TOOL_GROUPS.filter((group) => group.tools.every((name) => registered.includes(name)) && !group.tools.every((name) => active.includes(name)));
}

/** Always in a session that can run commands or read files. */
export const OUTPUT_RULE = 'Keep bulk out of your context: never print a whole log, long command output or large file; filter it first (grep, head, tail, wc, jq, or a short script) and read only the part you need.';

/** @param scripts Codemode alone is declared: scripts find the tools, as `tool_search` cannot be declared. */
export function moreToolsSection(groups: readonly ToolGroup[], scripts = false): string {
  const how = scripts ? 'find it with searchTools() in a codemode script' : `call ${TOOL_SEARCH} with its name first`;
  return [`Tools that are not declared yet. To use one, ${how}.`, ...groups.map((g) => `- ${g.name}: ${g.hint}`)].join('\n');
}
