/**
 * Tells the model when it keeps making the same failing call: weaker models can repeat one until
 * the context is full. Only failed calls count, since repeating one that works may be polling, and
 * the results are not compared, since many errors carry a time or a duration.
 *
 * On `turn_end`, whose results include the calls pi rejects before any `tool_result`: unknown tools
 * and invalid arguments.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** Every so many same failures in a row bring the note. */
export const REPEATS = 3;
const REPEAT_MESSAGE = 'nc-repeat';

export default function repeats(pi: ExtensionAPI): void {
  let last = '';
  let count = 0;

  pi.on('before_agent_start', () => {
    count = 0;
  });

  pi.on('turn_end', (event) => {
    if (event.outcome !== 'completed' || event.message.role !== 'assistant') return undefined;
    const failed = new Map(event.toolResults.map((result) => [result.toolCallId, result.isError]));
    let note: string | null = null;
    for (const block of event.message.content) {
      if (block.type !== 'toolCall') continue;
      const call = JSON.stringify([block.name, block.arguments]);
      count = !failed.get(block.id) ? 0 : call === last ? count + 1 : 1;
      last = call;
      if (count > 0 && count % REPEATS === 0) note = `Automatic note, not from the user; do not mention it. You made the same ${block.name} call ${count} times in a row and it failed each time. Do not send it again unchanged: read its error, then change the arguments or try another way.`;
    }
    return note ? { entries: [...event.entries, { type: 'custom_message', customType: REPEAT_MESSAGE, content: note, display: false }] } : undefined;
  });
}
