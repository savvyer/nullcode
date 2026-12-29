/** Comments on the lines of a diff (ui/changes.ts), kept until they are sent to the agent together. */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { viewState } from '../ctx.ts';
import { L } from '../i18n.ts';
import { isSameLine, type LineRef, type ReviewComment } from '../logic/review.ts';
import type { SessionView } from '../types.ts';
import { Button, I, IC, IconButton, useAutoGrow } from './kit/index.ts';

/** A comment being written; its text outlives the box, which goes away with the panel, another diff or a closed file. */
interface Draft extends ReviewComment { focus: boolean }
export const drafts = viewState(() => signal<Draft[]>([]));
/** Comments that were not sent yet. */
export const comments = viewState(() => signal<ReviewComment[]>([]));
/** Changes with the text of a draft, which draws nothing anew. */
export const commentTexts = viewState(() => signal(0));
let seq = 0;

/** Puts back what the last run of the app left. */
export function restoreComments(s: SessionView, sent: readonly ReviewComment[], writing: readonly ReviewComment[]): void {
  comments(s).value = [...sent.map((c) => ({ ...c, id: ++seq })), ...comments(s).value];
  drafts(s).value = [...writing.map((d) => ({ ...d, id: ++seq, focus: false })), ...drafts(s).value];
}

/** Opens a box for a comment, or goes to the one already open there. */
export function writeComment(s: SessionView, path: string, line: LineRef | null, commit: string | null): void {
  const there = drafts(s).value.find((d) => d.path === path && d.commit === commit && (line ? isSameLine(d.line, line) : !d.line));
  // Anew, so that its box mounts again and takes the focus.
  drafts(s).value = [...drafts(s).value.filter((d) => d !== there && d.text.trim()), { id: ++seq, path, line: line && { kind: line.kind, no: line.no, text: line.text }, commit, text: there?.text ?? '', focus: true }];
}

export function CommentBox({ s, draft, where, onSend }: { s: SessionView; draft: Draft; where?: string; onSend: () => void }): VNode {
  const [text, setText] = useState(draft.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, [text]);
  useEffect(() => {
    if (draft.focus) {
      ref.current?.focus({ preventScroll: true });
      ref.current?.closest('.chg-cm')?.scrollIntoView({ block: 'nearest' });
    }
    draft.focus = false;
  }, []);
  const close = () => {
    leave(ref.current);
    drafts(s).value = drafts(s).value.filter((d) => d !== draft);
  };
  const add = () => {
    if (!text.trim()) return;
    const { path, line, commit } = draft;
    comments(s).value = [...comments(s).value, { id: ++seq, path, line, commit, text: text.trim() }];
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    // What is typed stays; Cancel drops it.
    if (e.key === 'Escape') {
      if (text.trim()) leave(ref.current);
      else close();
    }
    else if (e.key === 'Enter' && !e.shiftKey) {
      add();
      if (e.metaKey || e.ctrlKey) onSend();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onInput = (e: Event) => {
    draft.text = (e.target as HTMLTextAreaElement).value;
    setText(draft.text);
    commentTexts(s).value++;
  };
  return html`<div class="chg-cm edit">
    ${where && html`<div class="p-note">${where}</div>`}
    <textarea ref=${ref} rows="1" aria-label=${L('Комментарий', 'Comment')} placeholder=${L('Что здесь изменить?', 'What should change here?')} value=${text} onInput=${onInput} onKeyDown=${onKey}></textarea>
    <div class="row"><${Button} small kind="primary" disabled=${!text.trim()} onClick=${add}>${L('Добавить', 'Add')}<//><${Button} small onClick=${close}>${L('Отмена', 'Cancel')}<//></div>
  </div>`;
}

/** Focuses what a comment is on before the comment goes away with the focus in it: its line, its file, or the panel. */
function leave(el: Element | null | undefined): void {
  (el?.closest('.df-l')?.querySelector<HTMLElement>('.df-n') ?? el?.closest('.chg-f')?.querySelector<HTMLElement>('.chg-open') ?? el?.closest('.chg')?.querySelector<HTMLElement>('.chg-bar button'))?.focus();
}

export function CommentCard({ s, c, where }: { s: SessionView; c: ReviewComment; where?: string }): VNode {
  const remove = (e: MouseEvent) => {
    leave(e.currentTarget as Element);
    comments(s).value = comments(s).value.filter((x) => x !== c);
  };
  return html`<div class="chg-cm"><${I} d=${IC.chat} /><div class="chg-cm-t">${where && html`<div class="p-note">${where}</div>`}${c.text}</div>
    <${IconButton} small icon=${IC.x} label=${L('Удалить комментарий', 'Delete the comment')} onClick=${remove} /></div>`;
}
