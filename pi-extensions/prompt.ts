/**
 * What nullcode adds to the system prompt to keep the model's context small: the output rule, and
 * the `more_tools` section with its `load_tool` tool (src/shared/more-tools.ts).
 *
 * Which groups are declared is not kept here: it is pi's active tool set, which pi records in the
 * transcript and restores for a resumed, forked or cloned session.
 *
 * The section and the tool stay as the session first got them, whatever is loaded later: the tool
 * list and the system prompt are the prefix of every request, and each change of it is a prompt
 * cache miss, so a load costs one (the group's declarations). The section is read back from the
 * transcript, so a restart does not change it either; only a group that a setting made available
 * later is added.
 *
 * Not pi's `tool_search` with `deferred` tools: the model would have to search for a tool it was
 * never told about, and codemode scripts could call a deferred tool that was not loaded.
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { CODEMODE_TOOL, groupsToLoad, LOAD_TOOL, MORE_TOOLS_SECTION, moreToolsSection, OUTPUT_RULE, TOOL_GROUPS, type ToolGroup } from '../src/shared/more-tools.ts';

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

export default function prompt(pi: ExtensionAPI): void {
  /** Group names `load_tool` is registered with. */
  let offered = '';

  function register(groups: ToolGroup[]): void {
    offered = groups.map((group) => group.name).join();
    pi.registerTool({
      name: LOAD_TOOL,
      label: 'Load tool',
      description: `Declare one of the tools named in <${MORE_TOOLS_SECTION}>. Its full description and arguments arrive with your next step; call it then.`,
      // Declared by the handler below, only in a session that has something to load.
      defaultActive: false,
      parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', enum: groups.map((group) => group.name) } } } as never,
      async execute(_toolCallId, raw) {
        const { name } = raw as { name: string };
        const group = TOOL_GROUPS.find((g) => g.name === name);
        const registered = pi.getAllTools().map((tool) => tool.name);
        // Named by the section of a session that began before a setting turned the group off.
        if (!group?.tools.every((tool) => registered.includes(tool))) throw new Error(`${name} is not available in this session`);
        const active = pi.getActiveTools();
        const added = group.tools.filter((tool) => !active.includes(tool));
        if (added.length > 0) pi.setActiveTools([...active, ...added]);
        return { content: [{ type: 'text', text: `${added.length > 0 ? 'Declared' : 'Already declared'}: ${group.tools.join(', ')}. Call ${group.tools[0]} in your next step.` }], details: {} };
      },
    });
  }

  pi.on('before_agent_start', (event, ctx) => {
    const options = event.systemPromptOptions;
    const active = pi.getActiveTools();
    // A chat has neither tool, and nothing to keep out.
    if (active.includes('bash') || active.includes('read')) options.promptGuidelines.push(OUTPUT_RULE);
    const toLoad = groupsToLoad(pi.getAllTools().map((tool) => tool.name), active);
    // Codemode alone is declared in its `only` mode, so `load_tool` could not be: scripts reach every group's tools from the start.
    if (toLoad.length > 0 && active.includes(CODEMODE_TOOL) && pi.getSettings().codemode?.mode === 'only') {
      pi.setActiveTools([...active, ...toLoad.flatMap((group) => group.tools)]);
      return;
    }
    const before = offeredBefore(ctx);
    const groups = TOOL_GROUPS.filter((group) => before.includes(group) || toLoad.includes(group));
    if (groups.length === 0) return;
    if (groups.map((group) => group.name).join() !== offered) register(groups);
    // Not registered where the session's tool allowlist leaves the tool out (a chat).
    if (!pi.getAllTools().some((tool) => tool.name === LOAD_TOOL)) return;
    if (!active.includes(LOAD_TOOL)) pi.setActiveTools([...pi.getActiveTools(), LOAD_TOOL]);
    options.sections[MORE_TOOLS_SECTION] = moreToolsSection(groups);
  });
}
