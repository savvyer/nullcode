/** The diff of one file: one column, deleted lines above the ones that replace them, as Zed shows it. */
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { FileChange } from '../../shared/changes.ts';
import { numberLines, type Extra, type NumberedLine } from '../../shared/diff.ts';
import { L, locale } from '../i18n.ts';
import { languageOf, pieces, tokenize, type Language, type Open, type Token } from '../logic/highlight.ts';
import { fits, widened } from '../logic/review.ts';
import { I, IC } from './kit/index.ts';

/** Lines one press on an arrow adds, as in Zed. */
const MORE_LINES = 5;

type Side = 'mod' | 'add' | 'del';
interface Row { line: NumberedLine; tokens: Token[]; side: Side | null }

/** Deleted lines go on from the old file's lines, the others from the new one's: a comment opened in one is not open in the other. */
function rowsOf(lines: NumberedLine[], language: Language | null): Row[] {
  let before: Open = null;
  let after: Open = null;
  const rows = lines.map((line): Row => {
    if (!language) return { line, tokens: [{ text: line.text, kind: null }], side: null };
    const { tokens, open } = tokenize(line.text, language, line.kind === 'del' ? before : after);
    if (line.kind !== 'add') before = open;
    if (line.kind !== 'del') after = open;
    return { line, tokens, side: null };
  });
  for (let i = 0; i < rows.length;) {
    let end = i;
    while (rows[end] && rows[end]!.line.kind !== 'ctx') end++;
    const run = rows.slice(i, end);
    const kinds = new Set(run.map((r) => r.line.kind));
    for (const r of run) r.side = kinds.size > 1 ? 'mod' : r.line.kind === 'add' ? 'add' : 'del';
    i = end + 1;
  }
  return rows;
}

const LineText = ({ line, tokens }: Row): VNode =>
  html`<span class="df-t">${line.text === '' ? ' ' : pieces(tokens, line.marks).map((p) => (p.kind || p.marked ? html`<span class=${`${p.kind ? `tk-${p.kind}` : ''}${p.marked ? ' mark' : ''}`}>${p.text}</span>` : p.text))}</span>`;

/** Arrow keys go from line to line: one Tab stop per file. */
function onGutterKey(e: KeyboardEvent): void {
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  const at = (e.target as Element).closest<HTMLElement>('.df-n');
  if (!step || !at) return;
  const all = [...(e.currentTarget as Element).querySelectorAll<HTMLElement>('.df-n')];
  all[all.indexOf(at) + step]?.focus();
  e.preventDefault();
}

/**
 * @param below What is under a line (comments), or null.
 * @param noted Changes when `below` would answer otherwise.
 * @param loadText The file's whole new text, for the lines around the changes.
 * @param onStale That text is not the one of this diff.
 */
export function FileDiff({ f, below, noted, onComment, loadText, onStale }: {
  f: FileChange; below: (line: NumberedLine) => ComponentChildren; noted: string; onComment: (line: NumberedLine) => void; loadText: () => Promise<string | null>; onStale: () => void;
}): VNode {
  const [more, setMore] = useState<{ f: FileChange; text: string[]; extra: ReadonlyMap<number, Extra> } | null>(null);
  // Asked for around the hunks of another version of the file.
  const wide = more?.f === f ? more : null;
  const expand = async (button: HTMLElement, i: number, dir: keyof Extra) => {
    const hunk = button.closest('.df-h');
    const text = wide?.text ?? (await loadText())?.replace(/\n$/, '').split('\n');
    if (!text || !fits(f.hunks, text)) return onStale();
    setMore((now) => {
      const extra = now?.f === f ? now.extra : new Map<number, Extra>();
      const old = extra.get(i) ?? { above: 0, below: 0 };
      return { f, text, extra: new Map(extra).set(i, { ...old, [dir]: old[dir] + MORE_LINES }) };
    });
    // The pressed arrow is gone with the line it was at.
    requestAnimationFrame(() => {
      const line = dir === 'above' ? hunk?.firstElementChild : hunk?.lastElementChild;
      (line?.querySelector<HTMLElement>('.df-more') ?? line?.querySelector<HTMLElement>('.df-n'))?.focus({ preventScroll: true });
    });
  };
  // Preact skips an element it was given before: typing, folding or commenting elsewhere must not draw thousands of lines.
  return useMemo(() => {
    const language = languageOf(f.path);
    const hunks = wide ? widened(f.hunks, wide.extra, wide.text) : f.hunks;
    const arrow = (i: number, dir: keyof Extra) => {
      const label = dir === 'above' ? L('Показать строки выше', 'Show lines above') : L('Показать строки ниже', 'Show lines below');
      return html`<button class="df-more" data-tip=${label} aria-label=${label} onClick=${(e: MouseEvent) => void expand(e.currentTarget as HTMLElement, i, dir)}><${I} d=${dir === 'above' ? IC.linesUp : IC.linesDown} /></button>`;
    };
    return html`<div class="df" onKeyDown=${onGutterKey}>${hunks.map((h, i) => {
      const rows = rowsOf(numberLines(h), language);
      const next = hunks[i + 1];
      const before = hunks[i - 1];
      const cut = next !== undefined && next.newStart > endOf(h);
      // A new or deleted file is all there.
      const whole = f.status === 'added' || f.status === 'deleted';
      const above = !whole && h.newStart > (before ? endOf(before) : 1);
      // Git gives three unchanged lines after a change, fewer only at the end of the file.
      const atEnd = wide ? endOf(h) > wide.text.length : h.lines.slice(-3).some((l) => l.kind !== 'ctx');
      const under = !whole && (next ? cut : !atEnd);
      return html`<div key=${i} class=${`df-h${cut ? ' cut' : ''}`}>${rows.map((r, at) => {
        const { line } = r;
        const notes = below(line);
        return html`<div key=${at} data-line=${`${line.kind === 'del' ? '-' : ''}${line.no}`} class=${`df-l ${line.kind}${r.side ? ` ${r.side}` : ''}${r.side && !rows[at - 1]?.side ? ' df-first' : ''}`}>
          <span class="df-e">${at === 0 && above ? arrow(i, 'above') : at === rows.length - 1 && under && arrow(i, 'below')}</span>
          <button class="df-n" tabindex=${i === 0 && at === 0 ? 0 : -1} aria-label=${line.kind === 'del' ? L(`Комментарий к удалённой строке ${line.no}`, `Comment on deleted line ${line.no}`) : L(`Комментарий к строке ${line.no}`, `Comment on line ${line.no}`)} onClick=${() => onComment(line)}><span>${line.kind === 'del' ? '' : line.no}</span><${I} d=${IC.plus} /></button>
          <${LineText} ...${r} />
          ${notes && html`<div class="df-u">${notes}</div>`}
        </div>`;
      })}</div>`;
    })}</div>`;
  }, [f, wide, noted, locale.value]);
}

const endOf = (h: FileChange['hunks'][number]): number => h.newStart + h.lines.filter((l) => l.kind !== 'del').length;
