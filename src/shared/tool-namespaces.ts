/**
 * Every tool beyond pi's `read`, `bash`, `edit`, `write` and our `background_stop` is registered `deferred`
 * in one of these namespaces and called from `codemode` scripts. pi's `codemode` section names each
 * namespace in one line, and a script reads a namespace's API and rules with `api()` when it needs
 * them. That answer is a tool result, after the cached prefix: the declarations and the system
 * prompt stay as the session first sent them (pi-package/extensions/prompt.ts).
 */

import { SUBAGENT_TOOLS } from './subagents.ts';
import { TASK_TOOLS } from './tasks.ts';
import { WEB_TOOLS } from './web.ts';

export const CODEMODE_TOOL = 'codemode';

/** pi's tool `namespace`; `description` is the namespace's line in the `codemode` section. */
export interface ToolNamespace {
  name: string;
  description: string;
}

/**
 * The line names the tools first: measured with a local model (qwen4, December 2026), a line
 * without them had it guess names such as `tools.subagents.run` before reading the API.
 */
const namespace = (name: string, tools: readonly string[], purpose: string): ToolNamespace => ({ name, description: `${tools.join(', ')}. ${purpose}` });

export const NAMESPACES = {
  browser: namespace('browser', ['browser'], 'Drive the app\'s built-in browser, which the user sees: open pages, read them, click, type, take screenshots, debug console and network.'),
  subagents: namespace('subagents', SUBAGENT_TOOLS, 'Delegate a self-contained task to an agent with a fresh context that returns only its final reply; also whenever the user asks for a subagent. Stop one with background_stop.'),
  tasks: namespace('tasks', TASK_TOOLS, 'A task list the user sees, for work of three or more steps: create it at the start and update each task as you go.'),
  web: namespace('web', WEB_TOOLS, 'Search the web and read public pages as Markdown, for current information and docs.'),
} as const satisfies Record<string, ToolNamespace>;

/** In every session that declares codemode, whose scripts are the only way to the namespaces. */
export const NAMESPACE_RULE = 'The namespaces in the codemode section hold more tools. Their arguments are not shown here: do not guess them. Before you use a namespace for the first time, send a script that is only `return await api("<namespace>")`; it returns the arguments and rules of its tools. Then call them from codemode scripts, each by its own name and with one object of named arguments: `await tools.<tool>({ name: value })`, never `tools.<namespace>`.';

/** Always in a session that can run commands or read files. */
export const OUTPUT_RULE = 'Keep bulk out of your context: never print a whole log, long command output or large file; filter it first (grep, head, tail, wc, jq, or a short script) and read only the part you need.';
