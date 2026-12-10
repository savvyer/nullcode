/**
 * Tools the model gets on demand (pi-package/extensions/prompt.ts): a group's declarations cost every
 * request of every session, so they are declared only after the model asks for the group by name.
 */
import { SUBAGENT_TOOLS } from './subagents.ts';

export const LOAD_TOOL = 'load_tool';
/** Tag of the system-prompt section that names the groups not declared yet. */
export const MORE_TOOLS_SECTION = 'more_tools';
export const CODEMODE_TOOL = 'codemode';

export interface ToolGroup {
  /** What the model passes to `load_tool`. */
  name: string;
  /** Registered inactive (`defaultActive: false`); a group whose tools are not all registered is not offered. */
  tools: readonly string[];
  /** One sentence for the section: what the group is for and when to load it. */
  hint: string;
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  { name: 'subagents', tools: SUBAGENT_TOOLS, hint: 'delegate a self-contained task to an agent with a fresh context that returns only its final reply; also whenever the user asks for a subagent.' },
  { name: 'codemode', tools: [CODEMODE_TOOL], hint: 'run one JavaScript script that calls the other tools and returns only what it prints; also whenever the user asks for codemode.' },
];

/** The groups `load_tool` can still declare: every tool registered, not all of them active. */
export function groupsToLoad(registered: readonly string[], active: readonly string[]): ToolGroup[] {
  return TOOL_GROUPS.filter((group) => group.tools.every((name) => registered.includes(name)) && !group.tools.every((name) => active.includes(name)));
}

/** Always in a session that can run commands or read files. */
export const OUTPUT_RULE = 'Keep bulk out of your context: never print a whole log, long command output or large file; filter it first (grep, head, tail, wc, jq, or a short script) and read only the part you need.';

export function moreToolsSection(groups: readonly ToolGroup[]): string {
  return ['Tools that are not declared yet. To use one, call load_tool with its name first.', ...groups.map((g) => `- ${g.name}: ${g.hint}`)].join('\n');
}
