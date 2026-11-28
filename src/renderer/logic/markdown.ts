/**
 * A small Markdown parser for model replies. It produces a tree of plain values (no HTML
 * strings); src/renderer/ui/md.ts turns it into Preact nodes, so model text always reaches the DOM
 * as text nodes and can never inject markup. Supported: fenced code, headings, lists, block
 * quotes, rules, paragraphs; inline code, bold, italic and links (shown, not navigable).
 * An unterminated fence (while streaming) runs to the end of the text.
 */

/** Inline content. */
export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] };

/** Block content. */
export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: number; c: Inline[] }
  | { t: 'code'; lang: string; v: string }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; start: number; items: Inline[][] }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' };

const FENCE = /^\s{0,3}(```|~~~)\s*([\w+#.-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+/;
const ORDERED = /^\s*(\d{1,9})[.)]\s+/;
const QUOTE = /^\s{0,3}>\s?/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

const isBlockStart = (line: string) => FENCE.test(line) || HEADING.test(line) || BULLET.test(line) || ORDERED.test(line) || QUOTE.test(line) || RULE.test(line);

/**
 * Parses Markdown into blocks.
 * @param src Markdown text.
 * @returns Blocks in order.
 */
export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(marker)) body.push(lines[i++]!);
      i++;
      out.push({ t: 'code', lang: fence[2] ?? '', v: body.join('\n') });
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: 'hr' });
      i++;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ t: 'h', level: heading[1]!.length, c: parseInline(heading[2] ?? '') });
      i++;
      continue;
    }
    if (BULLET.test(line) || ORDERED.test(line)) {
      const ordered = !BULLET.test(line);
      const pattern = ordered ? ORDERED : BULLET;
      const start = ordered ? Number(ORDERED.exec(line)![1]) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        if (pattern.test(l)) items.push(l.replace(pattern, ''));
        else if (l.trim() && /^\s{2,}/.test(l) && items.length > 0 && !isBlockStart(l)) items[items.length - 1] += ' ' + l.trim();
        else break;
        i++;
      }
      const parsed = items.map(parseInline);
      out.push(ordered ? { t: 'ol', start, items: parsed } : { t: 'ul', items: parsed });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(lines[i++]!.replace(QUOTE, ''));
      out.push({ t: 'quote', c: parseMarkdown(body.join('\n')) });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const body: string[] = [];
    while (i < lines.length && lines[i]!.trim() && (body.length === 0 || !isBlockStart(lines[i]!))) body.push(lines[i++]!.trim());
    out.push({ t: 'p', c: parseInline(body.join(' ')) });
  }
  return out;
}

/** Blocks of a text prefix that ends after a blank line outside a code fence. */
export interface MarkdownPrefix { prefix: string; blocks: Block[] }

/**
 * Length of the longest prefix of `src` that ends right after a blank line outside a fenced code
 * block. Every block ends at such a line, so the prefix parses to the same blocks on its own, and
 * appending text cannot change them.
 */
function stableLength(src: string): number {
  let fence: string | null = null;
  let stable = 0;
  let at = 0;
  for (;;) {
    const nl = src.indexOf('\n', at);
    if (nl < 0) return stable;
    const line = src.slice(at, nl);
    if (fence) {
      if (line.trimStart().startsWith(fence)) fence = null;
    } else {
      const open = FENCE.exec(line);
      if (open) fence = open[1]!;
      else if (!line.trim()) stable = nl + 1;
    }
    at = nl + 1;
  }
}

/**
 * Parses Markdown that grows by appending (a streaming reply), re-parsing only the text after
 * the stable prefix of the previous call. The result equals `parseMarkdown(src)`.
 * @param src Markdown text.
 * @param prev The prefix returned for an earlier version of the text, or null.
 * @returns The blocks and the prefix to pass next time.
 */
export function parseGrowing(src: string, prev: MarkdownPrefix | null): { blocks: Block[]; prefix: MarkdownPrefix } {
  const text = src.replace(/\r\n?/g, '\n');
  const base = prev && text.startsWith(prev.prefix) ? prev : { prefix: '', blocks: [] };
  const rest = text.slice(base.prefix.length);
  const cut = stableLength(rest);
  const prefix = cut > 0 ? { prefix: base.prefix + rest.slice(0, cut), blocks: [...base.blocks, ...parseMarkdown(rest.slice(0, cut))] } : base;
  return { blocks: [...prefix.blocks, ...parseMarkdown(rest.slice(cut))], prefix };
}

const isWord = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);

/**
 * Parses inline Markdown.
 * @param s One line or paragraph.
 * @returns Inline nodes; anything unparsed stays text.
 */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', v: buf });
    buf = '';
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length && /[\\`*_[\]()#+\-.!>~]/.test(s[i + 1]!)) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (s[i + run] === '`') run++;
      const close = s.indexOf('`'.repeat(run), i + run);
      if (close > i + run - 1) {
        flush();
        out.push({ t: 'code', v: s.slice(i + run, close).replace(/^ (.*) $/, '$1') });
        i = close + run;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] === ch) {
      const close = s.indexOf(ch + ch, i + 2);
      if (close > i + 2 && (ch === '*' || !isWord(s[close + 2]))) {
        flush();
        out.push({ t: 'strong', c: parseInline(s.slice(i + 2, close)) });
        i = close + 2;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] !== ch && s[i + 1] !== ' ' && s[i + 1] !== undefined && !(ch === '_' && isWord(s[i - 1]))) {
      let close = i + 1;
      while ((close = s.indexOf(ch, close)) > 0 && (s[close + 1] === ch || s[close - 1] === ' ')) close += 2;
      if (close > i + 1 && !(ch === '_' && isWord(s[close + 1]))) {
        flush();
        out.push({ t: 'em', c: parseInline(s.slice(i + 1, close)) });
        i = close + 1;
        continue;
      }
    }
    if (ch === '[') {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(s.slice(i));
      if (m) {
        flush();
        out.push({ t: 'link', href: m[2]!, c: parseInline(m[1]!) });
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/**
 * Plain text of inline nodes (copy, search, tests).
 * @param nodes Inline nodes.
 * @returns Their text.
 */
export function inlineText(nodes: Inline[]): string {
  return nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : inlineText(n.c))).join('');
}
