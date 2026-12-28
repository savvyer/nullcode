/**
 * Adds to a codemode script's result the errors of its tool calls that the result does not show.
 * A script that returns what `Promise.allSettled` gave it shows none: an Error turns into `{}` in
 * JSON. The model then knows that its calls failed but not why, and sends the same ones again.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { messageText } from '../../src/shared/pi-types.ts';
import { CODEMODE_TOOL } from '../../src/shared/tool-namespaces.ts';

const MAX_ERRORS = 5;
/** Each half holds what processes.ts says of a command that goes on, up to its output. */
const MAX_ERROR_CHARS = 1600;

/** Both ends of a long error: a failed command's begins with its output, and the reason comes last. */
function clip(error: string): string {
  const half = MAX_ERROR_CHARS / 2;
  return error.length <= MAX_ERROR_CHARS ? error : `${error.slice(0, half)}\n…\n${error.slice(-half)}`;
}

export default function scriptErrors(pi: ExtensionAPI): void {
  /** Errors of the calls of each running script, by the script's call id; each under the line it is shown as. */
  const failed = new Map<string, Map<string, string>>();

  pi.on('tool_execution_end', (event) => {
    // With a structured result the call resolved, as bash does for a command that failed: the script has it.
    if (event.parentToolCallId === undefined || !event.isError || event.result?.structuredContent !== undefined) return;
    const errors = failed.get(event.parentToolCallId) ?? new Map<string, string>();
    const error = clip(messageText(event.result?.content).trim());
    errors.set(`${event.toolName}: ${error}`, error);
    failed.set(event.parentToolCallId, errors);
  });

  pi.on('tool_result', (event) => {
    const errors = failed.get(event.toolCallId);
    failed.delete(event.toolCallId);
    if (event.toolName !== CODEMODE_TOOL || !errors) return undefined;
    // A returned array or object is JSON, with quotes and backslashes escaped.
    const shown = messageText(event.content).replace(/\\(["\\])/g, '$1');
    const hidden = [...errors].filter(([, error]) => {
      const lines = error.split('\n');
      return !shown.includes(lines[0]!) || !shown.includes(lines.at(-1)!);
    }).map(([line]) => line);
    if (hidden.length === 0) return undefined;
    const more = hidden.length > MAX_ERRORS ? `\n(${hidden.length - MAX_ERRORS} more)` : '';
    return { content: [...event.content, { type: 'text', text: `\nTool calls that failed in this script and are not in its output (ignore the ones it was meant to handle):\n${hidden.slice(0, MAX_ERRORS).join('\n')}${more}` }] };
  });

  // A script stopped before its result leaves its errors here.
  pi.on('agent_end', () => {
    failed.clear();
  });
}
