/** The diff of one file: one column, deleted lines above the ones that replace them, as Zed shows it. */
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useMemo } from 'preact/hooks';
import { signal } from '@preact/signals';
import type { FileChange } from '../../shared/changes.ts';
import { endOf, numberLines, type NumberedLine } from '../../shared/diff.ts';
import { viewState } from '../ctx.ts';
import { L, locale } from '../i18n.ts';
import { languageOf, pieces, tokenize, type Language, type Open, type Token } from '../logic/highlight.ts';
import { fits, textLines, widened, type Extra } from '../logic/review.ts';
import type { SessionView } from '../types.ts';
import { I, IC } from './kit/index.ts';

/** Lines one press on an arrow adds, as in Zed. */
const MORE_LINES = 5;

/** The lines the user asked for around the changes of a file; for the version `f` of it only. */
interface More { f: FileChange; drawn: FileChange; text: string[]; extra: ReadonlyMap<number, Extra> }
const more = viewState(() => signal<ReadonlyMap<string, More>>(new Map()));

/** The files as they are drawn: with those lines. */
export function drawnFiles(s: SessionView, files: FileChange[]): FileChange[] {
  const asked = more(s).value;
  return files.map((f) => (asked.get(f.id)?.f === f ? asked.get(f.id)!.drawn : f));
}

/** `mod`: in a run of both deleted and added lines. */
interface Row { line: NumberedLine; tokens: Token[]; mod: boolean }

/** Deleted lines go on from the old file's lines, the others from the new one's: a comment opened in one is not open in the other. */
function rowsOf(lines: NumberedLine[], language: Language | null): Row[] {
  let before: Open = null;
  let after: Open = null;
  const rows = lines.map((line): Row => {
    if (!language) return { line, tokens: [{ text: line.text, kind: null }], mod: false };
    const { tokens, open } = tokenize(line.text, language, line.kind === 'del' ? before : after);
    if (line.kind !== 'add') before = open;
    if (line.kind !== 'del') after = open;
    return { line, tokens, mod: false };
  });
  for (let i = 0; i < rows.length;) {
    let end = i;
    while (rows[end] && rows[end]!.line.kind !== 'ctx') end++;
    const run = rows.slice(i, end);
    const kinds = new Set(run.map((r) => r.line.kind));
    for (const r of run) r.mod = kinds.size > 1;
    i = end + 1;
  }
  return rows;
}

const LineText = ({ line, tokens }: Row): VNode =>
  html`<span class="df-t">${line.text === '' ? ' ' : pieces(tokens, line.marks).map((p) => (p.kind || p.marked ? html`<span class=${`${p.kind ? `tk-${p.kind}` : ''}${p.marked ? ' mark' : ''}`}>${p.text}</span>` : p.text))}${line.noEol && line.kind !== 'ctx' && html`<span class="df-eol">${L('нет перевода строки в конце', 'no newline at the end')}</span>`}</span>`;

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
 * @param drawn `f` with the lines asked for around its changes (`drawnFiles`).
 * @param below What is under a line (comments), or null.
 * @param noted Changes when `below` would answer otherwise.
 * @param loadText The file's whole new text, for the lines around the changes.
 * @param onStale That text is not the one of this diff.
 */
export function FileDiff({ s, f, drawn, below, noted, onComment, loadText, onStale }: {
  s: SessionView; f: FileChange; drawn: FileChange; below: (line: NumberedLine) => ComponentChildren; noted: string; onComment: (line: NumberedLine) => void; loadText: () => Promise<string | null>; onStale: () => void;
}): VNode {
  const expand = async (button: HTMLElement, i: number, dir: keyof Extra) => {
    const hunk = button.closest('.df-h');
    const before = more(s).value.get(f.id);
    const loaded = before?.f === f ? null : await loadText();
    const text = before?.f === f ? before.text : loaded === null ? null : textLines(loaded);
    if (!text || !fits(f.hunks, text)) return onStale();
    const now = more(s).value.get(f.id);
    const extra = new Map(now?.f === f ? now.extra : []);
    const old = extra.get(i) ?? { above: 0, below: 0 };
    extra.set(i, { ...old, [dir]: old[dir] + MORE_LINES });
    more(s).value = new Map(more(s).value).set(f.id, { f, text, extra, drawn: { ...f, hunks: widened(f.hunks, extra, text) } });
    // The pressed arrow is gone with the line it was at.
    requestAnimationFrame(() => {
      const line = dir === 'above' ? hunk?.firstElementChild : hunk?.lastElementChild;
      (line?.querySelector<HTMLElement>('.df-more') ?? line?.querySelector<HTMLElement>('.df-n'))?.focus({ preventScroll: true });
    });
  };
  // Apart from the comments, whose coming and going must not color thousands of lines again.
  const hunks = useMemo(() => {
    const language = languageOf(f.path);
    return drawn.hunks.map((h) => rowsOf(numberLines(h), language).map((r) => ({ ...r, text: html`<${LineText} ...${r} />` })));
  }, [drawn, locale.value]);
  // Preact skips an element it was given before: typing, folding or commenting elsewhere must not draw thousands of lines.
  return useMemo(() => {
    const arrow = (i: number, dir: keyof Extra) => {
      const label = dir === 'above' ? L('Показать строки выше', 'Show lines above') : L('Показать строки ниже', 'Show lines below');
      return html`<button class="df-more" data-tip=${label} aria-label=${label} onClick=${(e: MouseEvent) => void expand(e.currentTarget as HTMLElement, i, dir)}><${I} d=${dir === 'above' ? IC.linesUp : IC.linesDown} /></button>`;
    };
    // A new or deleted file is all there.
    const whole = f.status === 'added' || f.status === 'deleted';
    const known = more(s).value.get(f.id);
    const length = known?.f === f ? known.text.length : null;
    // Every row is a grid of its own, so all are told the width of the longest number.
    const last = drawn.hunks.at(-1);
    return html`<div class="df" style=${{ '--digits': last ? String(endOf(last) - 1).length : 0 }} onKeyDown=${onGutterKey}>${hunks.map((rows, i) => {
      const h = drawn.hunks[i]!;
      const next = drawn.hunks[i + 1];
      const before = drawn.hunks[i - 1];
      const cut = next !== undefined && next.newStart > endOf(h);
      const above = !whole && h.newStart > (before ? endOf(before) : 1);
      // Git gives three unchanged lines after a change, fewer only at the end of the file.
      const atEnd = length !== null ? endOf(h) > length : h.lines.slice(-3).some((l) => l.kind !== 'ctx');
      const under = !whole && (next ? cut : !atEnd);
      return html`<div key=${i} class=${`df-h${cut ? ' cut' : ''}`}>${rows.map(({ line, mod, text }, at) => {
        const notes = below(line);
        return html`<div key=${at} data-line=${lineKey(line)} class=${`df-l ${line.kind}${mod ? ' mod' : ''}`}>
          <span class="df-e">${at === 0 && above ? arrow(i, 'above') : at === rows.length - 1 && under && arrow(i, 'below')}</span>
          <button class="df-n" tabindex=${i === 0 && at === 0 ? 0 : -1} aria-label=${line.kind === 'del' ? L(`Комментарий к удалённой строке ${line.no}`, `Comment on deleted line ${line.no}`) : L(`Комментарий к строке ${line.no}`, `Comment on line ${line.no}`)} onClick=${() => onComment(line)}><span>${line.kind === 'del' ? '' : line.no}</span><${I} d=${IC.plus} /></button>
          ${text}
          ${notes && html`<div class="df-u">${notes}</div>`}
        </div>`;
      })}</div>`;
    })}</div>`;
  }, [f, hunks, noted, locale.value]);
}

const lineKey = (line: Pick<NumberedLine, 'kind' | 'no'>): string => `${line.kind === 'del' ? '-' : ''}${line.no}`;

/** The drawn lines of the panel's open files. */
export class DrawnLines {
  readonly #sections = new Map<string, HTMLElement>();
  readonly #rows = new Map<string, Map<string, HTMLElement>>();

  constructor(root: HTMLElement) {
    for (const el of root.querySelectorAll<HTMLElement>('.chg-f')) this.#sections.set(el.dataset['id']!, el);
  }

  section(file: FileChange): HTMLElement | undefined {
    return this.#sections.get(file.id);
  }

  row(file: FileChange, line: NumberedLine): HTMLElement | undefined {
    let rows = this.#rows.get(file.id);
    if (!rows) this.#rows.set(file.id, (rows = new Map([...(this.section(file)?.querySelectorAll<HTMLElement>('.df-l') ?? [])].map((el) => [el.dataset['line']!, el]))));
    return rows.get(lineKey(line));
  }
}
