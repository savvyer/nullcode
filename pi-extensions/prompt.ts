/**
 * What nullcode adds to the system prompt to keep the model's context small: the output rule, and
 * the `more_tools` section with its `load_tool` tool (src/shared/more-tools.ts).
 *
 * Which groups are declared is not kept here: it is pi's active tool set, which pi records in the
 * transcript and restores for a resumed, forked or cloned session. Everything else follows from
 * it at the start of each run, so the section, the tool's `name` values and whether the tool is
 * declared change only between runs: pi rebuilds a run's prompt from the options
 * `before_agent_start` left, and nothing reaches them later (pi 1.6.0). Within the run that loaded
 * a group the section still lists it, and `load_tool` answers a repeated call instead of failing.
 *
 * Not pi's `tool_search` with `deferred` tools: the model would have to search for a tool it was
 * never told about, and codemode scripts could call a deferred tool that was not loaded.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { CODEMODE_TOOL, groupsToLoad, LOAD_TOOL, MORE_TOOLS_SECTION, moreToolsSection, OUTPUT_RULE, TOOL_GROUPS, type ToolGroup } from '../src/shared/more-tools.ts';

export default function prompt(pi: ExtensionAPI): void {
  /** Group names `load_tool` is registered with. */
  let offered = '';

  function register(groups: ToolGroup[]): void {
    offered = groups.map((group) => group.name).join();
    pi.registerTool({
      name: LOAD_TOOL,
      label: 'Load tool',
      description: `Declare one of the tools named in <${MORE_TOOLS_SECTION}>. Its full description and arguments arrive with your next step; call it then.`,
      // Declared by the handler below, only while a group is left.
      defaultActive: false,
      parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', enum: groups.map((group) => group.name) } } } as never,
      async execute(_toolCallId, raw) {
        const { name } = raw as { name: string };
        const group = TOOL_GROUPS.find((g) => g.name === name);
        if (!group) throw new Error(`no tool ${name}`);
        const active = pi.getActiveTools();
        const added = group.tools.filter((tool) => !active.includes(tool));
        if (added.length > 0) pi.setActiveTools([...active, ...added]);
        return { content: [{ type: 'text', text: `${added.length > 0 ? 'Declared' : 'Already declared'}: ${group.tools.join(', ')}. Call ${group.tools[0]} in your next step.` }], details: {} };
      },
    });
  }

  pi.on('before_agent_start', (event) => {
    const options = event.systemPromptOptions;
    let active = pi.getActiveTools();
    // A chat has neither tool, and nothing to keep out.
    if (active.includes('bash') || active.includes('read')) options.promptGuidelines.push(OUTPUT_RULE);
    let groups = groupsToLoad(pi.getAllTools().map((tool) => tool.name), active);
    // Codemode alone is declared in its `only` mode, so `load_tool` could not be: scripts reach every group's tools from the start.
    if (groups.length > 0 && active.includes(CODEMODE_TOOL) && pi.getSettings().codemode?.mode === 'only') {
      active = [...active, ...groups.flatMap((group) => group.tools)];
      pi.setActiveTools(active);
      groups = [];
    }
    if (groups.length > 0 && groups.map((group) => group.name).join() !== offered) register(groups);
    // False where the session's tool allowlist leaves the tool out (a chat).
    const usable = groups.length > 0 && pi.getAllTools().some((tool) => tool.name === LOAD_TOOL);
    if (usable !== active.includes(LOAD_TOOL)) pi.setActiveTools(usable ? [...active, LOAD_TOOL] : active.filter((name) => name !== LOAD_TOOL));
    if (usable) options.sections[MORE_TOOLS_SECTION] = moreToolsSection(groups);
  });
}
