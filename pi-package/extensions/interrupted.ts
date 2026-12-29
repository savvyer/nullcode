/**
 * Marks a turn that a crash cut off, which pi's file does not tell from one that ended. Anything
 * else, a quit too, ends a turn with an assistant message (pi 1.11.0). Written to the file, since
 * the messages that follow later would hide it.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { INTERRUPTED_ENTRY } from '../../src/shared/session-data.ts';

export default function interrupted(pi: ExtensionAPI): void {
  pi.on('session_start', ({ reason }, ctx) => {
    if (reason !== 'startup' && reason !== 'resume') return;
    const last = ctx.sessionManager.getBranch().findLast((e) => e.type === 'message' || (e.type === 'custom' && e.customType === INTERRUPTED_ENTRY));
    if (last?.type !== 'message') return;
    // A branch may end inside a turn of its parent, whose entries are older than the branch.
    if (last.timestamp < (ctx.sessionManager.getHeader()?.timestamp ?? '')) return;
    const { message } = last;
    if (message.role === 'user' || message.role === 'toolResult' || (message.role === 'assistant' && message.stopReason === 'toolUse')) pi.appendEntry(INTERRUPTED_ENTRY);
  });
}
