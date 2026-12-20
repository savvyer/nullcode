/**
 * Every piece of model text becomes a text node; no HTML string is ever parsed, and HTML in the
 * text is shown as written. Images are never loaded. A click on an http(s) link or image opens it
 * in the default browser through the main process; the window itself never leaves the app origin.
 */
import { h, type ComponentChild } from 'preact';
import { useRef } from 'preact/hooks';
import { isWebUrl } from '../../shared/browser.ts';
import { call } from '../bridge.ts';
import { decodeEntities, parseGrowing, type MarkdownPrefix, type MarkedToken, type Token, type Tokens } from '../logic/markdown.ts';
import { toast } from './state.ts';

function openLink(e: MouseEvent, url: string): void {
  e.preventDefault();
  void call('system.openExternal', { url }).then((r) => {
    if (!r.ok) toast(r.error);
  });
}

function link(key: number, href: string, children: ComponentChild): ComponentChild {
  if (!isWebUrl(href)) return h('span', { key, class: 'lnk', 'data-tip': href }, children);
  return h('a', { key, class: 'lnk', href, 'data-tip': href, onClick: (e: MouseEvent) => openLink(e, href), onAuxClick: (e: MouseEvent) => e.button === 1 && openLink(e, href) }, children);
}

function inline(tokens: Token[] | undefined): ComponentChild[] {
  return (tokens ?? []).map((token, key) => {
    // marked's Token includes a catch-all type that defeats narrowing; anything else is shown as written.
    const t = token as MarkedToken;
    switch (t.type) {
      case 'text':
        return t.tokens ? inline(t.tokens) : decodeEntities(t.text);
      case 'escape':
        return t.text;
      case 'html':
        // Models break lines inside table cells with <br>; any other tag stays as written.
        return /^<br\s*\/?>$/i.test(t.text) ? h('br', { key }) : t.text;
      case 'codespan':
        return h('code', { key }, t.text);
      case 'strong':
        return h('strong', { key }, inline(t.tokens));
      case 'em':
        return h('em', { key }, inline(t.tokens));
      case 'del':
        return h('del', { key }, inline(t.tokens));
      case 'br':
        return h('br', { key });
      case 'link':
        return link(key, t.href, inline(t.tokens));
      case 'image':
        return link(key, t.href, t.text ? decodeEntities(t.text) : t.href);
      case 'checkbox':
        return h('input', { key, type: 'checkbox', checked: t.checked, disabled: true });
      default:
        return token.raw;
    }
  });
}

function cell(tag: 'th' | 'td', c: Tokens.TableCell, key: number): ComponentChild {
  return h(tag, { key, style: c.align ? { textAlign: c.align } : undefined }, inline(c.tokens));
}

function block(token: Token, key: number): ComponentChild {
  const t = token as MarkedToken;
  switch (t.type) {
    case 'paragraph':
      return h('p', { key }, inline(t.tokens));
    case 'text':
      return h('p', { key }, t.tokens ? inline(t.tokens) : decodeEntities(t.text));
    case 'html':
      return h('p', { key, class: 'raw' }, t.text.replace(/\n+$/, ''));
    case 'heading':
      return h(t.depth <= 2 ? 'h3' : 'h4', { key }, inline(t.tokens));
    case 'code':
      return h('pre', { key }, h('code', { 'data-lang': t.lang?.split(/\s/)[0] || null }, t.text));
    case 'blockquote':
      return h('blockquote', { key }, t.tokens.map(block));
    case 'list': {
      const items = t.items.map((it, i) => h('li', { key: i, class: it.task ? 'md-task' : undefined }, listItem(it)));
      return t.ordered ? h('ol', { key, start: t.start === 1 || t.start === '' ? undefined : t.start }, items) : h('ul', { key }, items);
    }
    case 'table':
      return h('div', { key, class: 'md-table' }, h('table', null,
        h('thead', null, h('tr', null, t.header.map((c, i) => cell('th', c, i)))),
        t.rows.length > 0 ? h('tbody', null, t.rows.map((r, j) => h('tr', { key: j }, r.map((c, i) => cell('td', c, i))))) : null));
    case 'hr':
      return h('hr', { key });
    default:
      return h('p', { key }, token.raw);
  }
}

/** A tight item's text and checkbox stay inline; nested lists, code and quotes are blocks. */
function listItem(it: Tokens.ListItem): ComponentChild[] {
  return it.tokens.map((t, key) => (t.type === 'checkbox' ? inline([t]) : t.type === 'text' && !it.loose ? h('span', { key }, inline([t])) : block(t, key)));
}

/** The parse is kept per text; while a reply streams, only the text after its last complete block is parsed again. */
export function Markdown({ text }: { text: string }): ComponentChild {
  const memo = useRef<{ text: string; tokens: Token[]; prefix: MarkdownPrefix | null }>({ text: '', tokens: [], prefix: null });
  const m = memo.current;
  if (m.text !== text || m.prefix === null) {
    const parsed = parseGrowing(text, m.prefix);
    memo.current = { text, tokens: parsed.tokens, prefix: parsed.prefix };
  }
  return h('div', { class: 'md' }, memo.current.tokens.map(block));
}
