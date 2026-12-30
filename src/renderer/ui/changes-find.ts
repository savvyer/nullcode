/** The search over the diffs of the Changes panel (ui/changes.ts). */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { FileChange } from '../../shared/changes.ts';
import { viewState } from '../ctx.ts';
import { L } from '../i18n.ts';
import { findIn, MAX_MATCHES, pattern, type FindQuery, type Match } from '../logic/find.ts';
import type { LiveView, SessionView } from '../types.ts';
import { DrawnLines } from './diff.ts';
import { IC, IconButton, SearchField } from './kit/index.ts';

/** `asked` counts the times the user asked for the search: each takes them to its field. The query stays for the next time. */
export const finding = viewState(() => signal<{ open: boolean; asked: number; query: FindQuery }>({ open: false, asked: 0, query: { text: '', matchCase: false, wholeWord: false, regex: false } }));

/** What is selected in a diff is what is looked for. */
function selected(): string {
  const picked = getSelection();
  const text = picked?.toString() ?? '';
  return text && !text.includes('\n') && picked!.anchorNode?.parentElement?.closest('.df') ? text : '';
}

export function toggleFind(s: SessionView, open: boolean): void {
  const old = finding(s).value;
  finding(s).value = open ? { open, asked: old.asked + 1, query: { ...old.query, text: selected() || old.query.text } } : { ...old, open };
}

const FIND = 'nc-find';
const FIND_NOW = 'nc-find-now';

/** The characters of a match, over the pieces a line is colored in. */
function rangeOf(row: HTMLElement, { from, to }: Match): Range | null {
  const range = document.createRange();
  const texts = document.createTreeWalker(row.querySelector('.df-t')!, NodeFilter.SHOW_TEXT);
  let start = 0;
  let begun = false;
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const end = start + node.textContent!.length;
    if (!begun && from < end) {
      range.setStart(node, from - start);
      begun = true;
    }
    if (begun && to <= end) {
      range.setEnd(node, to - start);
      return range;
    }
    start = end;
  }
  return null;
}

/**
 * @param files As they are drawn.
 * @param shownKey Changes when another diff is shown.
 * @param view What of the panel is not under a bar.
 * @param withOpen Opens a file and hands over the drawn lines.
 */
export function FindBar({ s, root, files, shownKey, view, withOpen, onClose }: {
  s: LiveView; root: { current: HTMLElement | null }; files: FileChange[]; shownKey: string;
  view: (section: HTMLElement | undefined) => { top: number; bottom: number }; withOpen: (file: FileChange, then: (lines: DrawnLines, scroller: HTMLElement) => void) => void; onClose: () => void;
}): VNode {
  const { query, asked } = finding(s).value;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), [asked]);
  const re = useMemo(() => pattern(query), [query]);
  const matches = useMemo(() => (re ? findIn(files, re) : []), [re, ...files]);
  /** The match gone to; another query starts at its first one. */
  const [gone, setGone] = useState<{ re: RegExp | null; i: number }>({ re: null, i: 0 });
  const at = Math.min(gone.re === re ? gone.i : 0, matches.length - 1);
  const now = useRef(at);
  now.current = at;
  const ranges = useRef<Array<Range | null>>([]);
  const markNow = () => {
    const range = ranges.current[now.current];
    const mark = new Highlight(...(range ? [range] : []));
    mark.priority = 1;
    CSS.highlights.set(FIND_NOW, mark);
  };
  // Marked over the drawn text (the CSS Custom Highlight API), so a search draws no line anew. Lines come and go as files open.
  useEffect(() => {
    let frame = 0;
    const paint = () => {
      const lines = new DrawnLines(root.current!);
      ranges.current = matches.map((m) => {
        const row = lines.row(m.file, m.line);
        return row ? rangeOf(row, m) : null;
      });
      const all = new Highlight();
      for (const range of ranges.current) if (range) all.add(range);
      CSS.highlights.set(FIND, all);
      markNow();
    };
    paint();
    const drawn = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint);
    });
    drawn.observe(root.current!, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(frame);
      drawn.disconnect();
      CSS.highlights.delete(FIND);
      CSS.highlights.delete(FIND_NOW);
    };
  }, [matches]);
  useEffect(markNow, [matches, at]);
  // Also as the user types: the first match comes into view. Not when a refresh changes the diff under the reader.
  useEffect(() => {
    const m = matches[at];
    if (!m) return;
    withOpen(m.file, (lines, scroller) => {
      const row = lines.row(m.file, m.line);
      const box = row && rangeOf(row, m)?.getBoundingClientRect();
      if (!box) return;
      const { top, bottom } = view(lines.section(m.file));
      if (box.top < top || box.bottom > bottom) scroller.scrollBy({ top: box.top - top - (bottom - top) / 3 });
      const code = row.closest('.chg-b')!;
      const { left, right } = code.getBoundingClientRect();
      // The columns before the code stay when it scrolls sideways; long line numbers widen them.
      const start = row.querySelector('.df-n')!.getBoundingClientRect().right;
      if (box.left < start || box.right > right) code.scrollBy({ left: box.left - start - (right - left) / 3 });
    });
  }, [re, at, shownKey, matches.length > 0]);
  const step = (dir: 1 | -1) => { if (matches.length > 0) setGone({ re, i: (at + dir + matches.length) % matches.length }); };
  const set = (patch: Partial<FindQuery>) => { finding(s).value = { ...finding(s).value, query: { ...query, ...patch } }; };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') onClose();
    else if (e.key === 'Enter' && e.target === input.current) step(e.shiftKey ? -1 : 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const wrong = query.text !== '' && !re;
  const total = matches.length === MAX_MATCHES ? `${MAX_MATCHES}+` : `${matches.length}`;
  const count = query.text === '' ? '' : wrong ? L('Ошибка', 'Not valid') : matches.length === 0 ? L('Не найдено', 'No results') : L(`${at + 1} из ${total}`, `${at + 1} of ${total}`);
  const option = (name: 'matchCase' | 'wholeWord' | 'regex', sign: string, label: string) =>
    html`<button class="find-o" aria-pressed=${query[name]} aria-label=${label} data-tip=${label} onClick=${() => set({ [name]: !query[name] })}>${sign}</button>`;
  return html`<div class="chg-find" role="search" onKeyDown=${onKey}>
    <${SearchField} label=${L('Поиск по изменениям', 'Search the changes')} placeholder=${L('Поиск', 'Search')} inputRef=${input} value=${query.text} onInput=${(text: string) => set({ text })}>
      ${option('matchCase', 'Aa', L('Учитывать регистр', 'Match case'))}
      ${option('wholeWord', 'ab', L('Слово целиком', 'Whole word'))}
      ${option('regex', '.*', L('Регулярное выражение', 'Regular expression'))}
    <//>
    <span class=${`chg-count${wrong ? ' err' : ''}`} role="status" data-tip=${wrong ? L('Регулярное выражение с ошибкой', 'Not a valid regular expression') : undefined}>${count}</span>
    <${IconButton} small icon=${IC.up} label=${L('Предыдущее совпадение', 'Previous match')} disabled=${matches.length === 0} onClick=${() => step(-1)} />
    <${IconButton} small icon=${IC.down} label=${L('Следующее совпадение', 'Next match')} disabled=${matches.length === 0} onClick=${() => step(1)} />
    <${IconButton} small icon=${IC.x} label=${L('Закрыть поиск', 'Close the search')} onClick=${onClose} />
  </div>`;
}
