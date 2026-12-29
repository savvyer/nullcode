/**
 * What the user wrote and the model has not got: the composer, the messages waiting in pi's queue
 * and the comments on changes. Each view's is saved at every change ('unsent.save') and comes back
 * with the view when the app starts again. Nothing is sent by itself then: a message that waited
 * goes back to the composer, as whenever pi ends with a queue.
 */
import { batch, effect, untracked } from '@preact/signals';
import { messageText, type SessionEntry, type UserMessage } from '../shared/pi-types.ts';
import { call } from './bridge.ts';
import { svc } from './ctx.ts';
import { withPlainMentions } from './logic/completer.ts';
import type { ReviewComment } from './logic/review.ts';
import { entryTime, parseUserText, withQueued, type QueuedItem } from './logic/transcript.ts';
import type { ComposerAttachment, SentMessage, SessionView, WrittenMessage } from './types.ts';
import { comments, commentTexts, drafts, restoreComments } from './ui/changes-comments.ts';
import { attachmentId } from './ui/composer.ts';

interface Unsent extends WrittenMessage {
  /** Of the empty chat, which has no session to tell it. */
  project: string | null;
  sent: SentMessage[];
  comments: ReviewComment[];
  /** Comments still being written. */
  commentDrafts: ReviewComment[];
}

/** What the last run of the app left, until its view takes it; null before it is read. */
let left: Record<string, Partial<Unsent>> | null = null;

const kept = new WeakSet<SessionView>();

export async function loadUnsent(): Promise<void> {
  const r = await call('unsent.load');
  left = r.ok ? r.value : {};
}

function unsentOf(v: SessionView): Unsent | null {
  commentTexts(v).value;
  const text = v.draft.value;
  const unsent = {
    text,
    attachments: v.attachments.value,
    mentions: svc('attachments').mentions(v, text),
    sent: v.sent.value,
    comments: comments(v).value,
    commentDrafts: drafts(v).value.filter((d) => d.text.trim()).map(({ focus: _, ...d }) => d),
  };
  if (!text.trim() && [unsent.attachments, unsent.sent, unsent.comments, unsent.commentDrafts].every((list) => list.length === 0)) return null;
  return { ...unsent, project: v.id === null ? v.project.value : null };
}

/** Gives a view what was left in it, and saves it from now on. Before `loadUnsent` it does nothing: who calls that keeps the views there are then. */
export function keepUnsent(v: SessionView): void {
  if (!left || kept.has(v)) return;
  kept.add(v);
  const was = left[v.id ?? ''];
  delete left[v.id ?? ''];
  // Views are made inside a computed, which must not depend on what they hold.
  untracked(() => {
    if (was) {
      batch(() => {
        if (v.id === null) v.project.value ??= was.project ?? null;
        putBack(v, [{ text: was.text ?? '', attachments: was.attachments ?? [], mentions: was.mentions ?? [] }]);
        v.sent.value = [...(was.sent ?? []), ...v.sent.value];
        restoreComments(v, was.comments ?? [], was.commentDrafts ?? []);
      });
    }
    let saved = was !== undefined;
    effect(() => {
      const content = unsentOf(v);
      if (!content && !saved) return;
      saved = content !== null;
      void call('unsent.save', { sessionId: v.id, content: content && { ...content } });
    });
  });
}

/** Puts messages into the composer as they were written, above what is there. */
export function putBack(v: SessionView, messages: readonly WrittenMessage[]): void {
  batch(() => {
    for (const path of messages.flatMap((m) => m.mentions)) svc('attachments').pick(v, path);
    v.draft.value = withQueued(messages.map((m) => m.text), v.draft.value);
    // Ids count from the start of the app.
    v.attachments.value = [...messages.flatMap((m) => m.attachments.map((a) => ({ ...a, id: attachmentId() }))), ...v.attachments.value];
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

/**
 * Forgets the sent messages the session has got, and leaves those that wait in pi's queue. The
 * file decides and not the events: the window may have been closed, or the app crashed, in between.
 * @param lost pi does nothing more with the others: back to the composer.
 */
export function settleSent(v: SessionView, entries: readonly SessionEntry[], lost: boolean): void {
  // One on its way is in neither place yet.
  if (v.sent.value.length === 0 || v.sending.value) return;
  const queued = v.t.value.queued.map((q) => q.text);
  const since = Math.min(...v.sent.value.map((m) => m.at));
  const got = entries.flatMap((e) => {
    const message = e.type === 'message' ? (e as Extract<SessionEntry, { type: 'message' }>).message : null;
    const at = message?.role === 'user' ? entryTime(e, message) ?? 0 : 0;
    return at >= since ? [{ text: parseUserText(messageText((message as UserMessage).content)).text, at }] : [];
  });
  const take = <T>(list: T[], is: (x: T) => boolean): boolean => {
    const at = list.findIndex(is);
    if (at >= 0) list.splice(at, 1);
    return at >= 0;
  };
  const waiting: SentMessage[] = [];
  const back: SentMessage[] = [];
  // Of messages with the same text the model gets the older first: the newer ones wait.
  for (const m of v.sent.value.toReversed()) {
    const text = shownText(m);
    if (take(queued, (q) => q === text)) waiting.unshift(m);
    // pi may add lines about resized pictures.
    else if (take(got, (g) => g.at >= m.at && (g.text === text || g.text.startsWith(`${text}\n\n`)))) discard(m.attachments);
    else (lost ? back : waiting).unshift(m);
  }
  batch(() => {
    v.sent.value = waiting;
    if (back.length > 0) putBack(v, back);
  });
}
