import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { L } from '../../i18n.ts';
import { queryWords } from '../../logic/search.ts';
import { SearchField } from './form.ts';
import { IC } from './icons.ts';
import { OptionRow } from './option.ts';

interface SearchItem {
  key: string;
  label: string;
  /** Searched too. */
  hint?: string;
  mono?: boolean;
  /** Heading shown above it when it differs from the previous item's. */
  section?: string;
}

/** More rows than anyone reads; the search finds the rest. */
const MAX_ROWS = 200;

/** A list to choose one item from, with a search over it. `items`: null while they load. */
export function SearchList({ label, items, current, empty, onPick }: { label: string; items: SearchItem[] | null; current: string | null; empty: string; onPick: (key: string) => void }): VNode {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const found = useMemo(() => {
    const words = queryWords(query);
    return (items ?? []).filter((it) => words.every((w) => `${it.label} ${it.hint ?? ''}`.toLowerCase().includes(w)));
  }, [items, query]);
  const shown = found.slice(0, MAX_ROWS);
  useEffect(() => setActive(query ? 0 : Math.max(0, shown.findIndex((it) => it.key === current))), [query, items]);
  useLayoutEffect(() => input.current?.focus({ preventScroll: true }), []);
  useLayoutEffect(() => { list.current?.querySelector('.opt.on')?.scrollIntoView({ block: 'nearest' }); }, [active, items]);
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      const it = shown[active];
      if (it) onPick(it.key);
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && shown.length > 0) setActive((active + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return html`<${SearchField} cls="sl-q" label=${label} placeholder=${label} inputRef=${input} value=${query} onInput=${setQuery} onKeyDown=${onKey} />
    <div class="sl" role="listbox" aria-label=${label} ref=${list}>
      ${shown.map((it, i) => html`${it.section && it.section !== shown[i - 1]?.section && html`<div class="opt-h">${it.section}</div>`}
        <${OptionRow} key=${it.key} role="option" tabindex="-1" aria-selected=${it.key === current} on=${i === active} label=${it.label} hint=${it.hint} mono=${it.mono} icon=${IC.check} iconCls=${it.key === current ? '' : 'off'} onClick=${() => onPick(it.key)} />`)}
      ${shown.length === 0 && html`<div class="mp-empty">${items === null ? L('Загружаю…', 'Loading…') : query ? L('Ничего не найдено', 'Nothing found') : empty}</div>`}
      ${found.length > MAX_ROWS && html`<div class="mp-empty">${L(`И ещё ${found.length - MAX_ROWS}: уточните поиск`, `${found.length - MAX_ROWS} more: narrow the search`)}</div>`}
    </div>`;
}
