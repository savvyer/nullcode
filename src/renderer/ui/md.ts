/**
 * Renders the Markdown tree of src/renderer/logic/markdown.ts as Preact nodes. Every piece of
 * model text becomes a text node; no HTML string is ever parsed. Links are shown with their URL
 * as a tooltip and do not navigate (the window never leaves the app origin).
 */
import { h, type ComponentChild } from 'preact';
import { useRef } from 'preact/hooks';
import { parseGrowing, type Block, type Inline, type MarkdownPrefix } from '../logic/markdown.ts';

function inline(nodes: Inline[]): ComponentChild[] {
  return nodes.map((n) => {
    switch (n.t) {
      case 'text':
        return n.v;
      case 'code':
        return h('code', null, n.v);
      case 'strong':
        return h('strong', null, inline(n.c));
      case 'em':
        return h('em', null, inline(n.c));
      case 'link':
        return h('span', { class: 'lnk', title: n.href }, inline(n.c));
    }
  });
}

function block(b: Block, key: number): ComponentChild {
  switch (b.t) {
    case 'p':
      return h('p', { key }, inline(b.c));
    case 'h':
      return h(b.level <= 2 ? 'h3' : 'h4', { key }, inline(b.c));
    case 'code':
      return h('pre', { key }, h('code', { 'data-lang': b.lang || null }, b.v));
    case 'ul':
      return h('ul', { key }, b.items.map((it, i) => h('li', { key: i }, inline(it))));
    case 'ol':
      return h('ol', { key, start: b.start === 1 ? undefined : b.start }, b.items.map((it, i) => h('li', { key: i }, inline(it))));
    case 'quote':
      return h('blockquote', { key }, b.c.map(block));
    case 'hr':
      return h('hr', { key });
  }
}

/**
 * Markdown as nodes. The parse is kept per text; while a reply streams, only the text after its
 * last complete block is parsed again.
 * @param props `text`: Markdown source.
 * @returns A `.md` container.
 */
export function Markdown({ text }: { text: string }): ComponentChild {
  const memo = useRef<{ text: string; blocks: Block[]; prefix: MarkdownPrefix | null }>({ text: '', blocks: [], prefix: null });
  const m = memo.current;
  if (m.text !== text || m.prefix === null) {
    const parsed = parseGrowing(text, m.prefix);
    memo.current = { text, blocks: parsed.blocks, prefix: parsed.prefix };
  }
  return h('div', { class: 'md' }, memo.current.blocks.map(block));
}
