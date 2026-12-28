/**
 * Tells the model when it keeps making the same call for nothing: weaker models can repeat one until
 * the context is full. That is a call that fails each time, or one that gives the same result each
 * time, which takes more of them, since it may be polling. The results of failed calls are not
 * compared: many errors carry a time or a duration.
 *
 * On `turn_end`, whose results include the calls pi rejects before any `tool_result`: unknown tools
 * and invalid arguments.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { messageText } from '../../src/shared/pi-types.ts';

/** Every so many same failures in a row bring the note. */
export const REPEATS = 3;
/** Every so many calls in a row with the same result bring it. */
export const SAME_RESULTS = 5;
const REPEAT_MESSAGE = 'nc-repeat';
/** pi's own line in a script's result, different each time. */
const WALL_TIME = /^Wall time .*$/m;

const NOTE = 'Automatic note, not from the user; do not mention it.';
const ADVICE = 'Unless you are waiting for something to be ready, do not send it again unchanged: change the arguments or try another way; to wait, pause between the calls.';

export default function repeats(pi: ExtensionAPI): void {
  let last = { call: '', result: '' };
  let failures = 0;
  let same = 0;

  pi.on('before_agent_start', () => {
    failures = 0;
    same = 0;
  });

  pi.on('turn_end', (event) => {
    if (event.outcome !== 'completed' || event.message.role !== 'assistant') return undefined;
    const results = new Map(event.toolResults.map((result) => [result.toolCallId, result]));
    let note: string | null = null;
    for (const block of event.message.content) {
      const result = block.type === 'toolCall' ? results.get(block.id) : undefined;
      if (block.type !== 'toolCall' || !result) continue;
      const call = JSON.stringify([block.name, block.arguments]);
      const text = messageText(result.content).replace(WALL_TIME, '');
      const again = call === last.call;
      failures = !result.isError ? 0 : again ? failures + 1 : 1;
      same = again && text === last.result ? same + 1 : 1;
      last = { call, result: text };
      if (failures > 0 && failures % REPEATS === 0) note = `${NOTE} You made the same ${block.name} call ${failures} times in a row, and each time it ended with an error or a non-zero exit code. Read its result. ${ADVICE}`;
      else if (failures === 0 && same % SAME_RESULTS === 0) note = `${NOTE} You made the same ${block.name} call ${same} times in a row and got the same result each time: you already have it. ${ADVICE}`;
    }
    return note ? { entries: [...event.entries, { type: 'custom_message', customType: REPEAT_MESSAGE, content: note, display: false }] } : undefined;
  });
}
