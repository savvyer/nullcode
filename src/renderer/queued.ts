/**
 * Messages given to pi that wait in its queue, as they were written in the composer: pi gives back
 * only the text it got, and "Edit" or the end of pi returns the whole message.
 */
import { batch } from '@preact/signals';
import { call } from './bridge.ts';
import { svc } from './ctx.ts';
import { withPlainMentions } from './logic/completer.ts';
import { parseUserText, withQueued, type QueuedItem } from './logic/transcript.ts';
import type { ComposerAttachment, SessionView, WrittenMessage } from './types.ts';

/** Puts messages into the composer as they were written, above what is there. */
export function putBack(v: SessionView, messages: readonly WrittenMessage[]): void {
  batch(() => {
    for (const path of messages.flatMap((m) => m.mentions)) svc('attachments').pick(v, path);
    v.draft.value = withQueued(messages.map((m) => m.text), v.draft.value);
    v.attachments.value = [...messages.flatMap((m) => m.attachments), ...v.attachments.value];
  });
}

/** For attachments that were removed, or whose message the model got. */
export function discard(attachments: readonly ComposerAttachment[]): void {
  for (const a of attachments) {
    if (a.kind === 'upload') void call('files.discardAttachment', { token: a.token });
    else if (a.kind === 'element') void call('browser.discardElement', { token: a.token });
  }
}

/** The text of a message as the chat shows it. */
const shownText = (m: WrittenMessage): string => parseUserText(withPlainMentions(m.text, m.mentions)).text;

/** Moves messages out of pi's queue back into the composer. */
export function returnQueued(v: SessionView, items: readonly QueuedItem[]): void {
  const sent = [...v.sent.value];
  const messages = items.map((item): WrittenMessage => {
    const same = sent.filter((m) => shownText(m) === item.text);
    const fitting = same.filter((m) => m.attachments.every((a) => item.chips.some((c) => (a.kind === 'chat' ? c.path === a.sessionId : c.name === a.name))));
    // The most attachments: a message without any fits every item.
    const message = fitting.toSorted((a, b) => b.attachments.length - a.attachments.length)[0] ?? same[0];
    if (!message) return { text: item.text, attachments: [], mentions: [] };
    sent.splice(sent.indexOf(message), 1);
    return message;
  });
  batch(() => {
    v.sent.value = sent;
    putBack(v, messages);
  });
}

/** Forgets the sent messages that left pi's queue: the model got them. */
export function settleSent(v: SessionView): void {
  // The queue may not list one on its way yet.
  if (v.sent.value.length === 0 || v.sending.value) return;
  const queued = v.t.value.queued.map((q) => q.text);
  const waiting: WrittenMessage[] = [];
  // Of messages with the same text the model gets the older first: the newer ones wait.
  for (const m of v.sent.value.toReversed()) {
    const at = queued.indexOf(shownText(m));
    if (at < 0) discard(m.attachments);
    else {
      queued.splice(at, 1);
      waiting.unshift(m);
    }
  }
  v.sent.value = waiting;
}
