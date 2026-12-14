/**
 * marked's lexer gives plain token objects with the source text unescaped; src/renderer/ui/md.ts
 * turns them into Preact nodes, so model text always reaches the DOM as text nodes and can never
 * inject markup. marked's HTML renderer is never used. An unterminated fence (while streaming)
 * runs to the end of the text.
 */
import { Lexer, type MarkedToken, type Token, type Tokens } from 'marked';

export type { MarkedToken, Token, Tokens };

const visible = (tokens: Token[]) => tokens.filter((t) => t.type !== 'space' && t.type !== 'def');

export function parseMarkdown(src: string): Token[] {
  return visible(Lexer.lex(src, { gfm: true }));
}

/** Tokens of a text prefix that no appended text can change. */
export interface MarkdownPrefix { prefix: string; tokens: Token[] }

const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:/m;
const EMPTY: MarkdownPrefix = { prefix: '', tokens: [] };

/** A block that a blank line ends for good; a list or indented code can go on after one. */
const closedByBlank = (t: Token) => t.type !== 'list' && !(t.type === 'code' && t.codeBlockStyle === 'indented');

/**
 * Parses Markdown that grows by appending (a streaming reply), lexing only the text after the
 * stable prefix of the previous call. marked may regroup the blocks before the last one as text
 * is appended ("x\n-|-\n10. ten\n-" is three blocks, with "->" one paragraph again), so the prefix
 * ends only at a blank line after a block that a blank line ends. The result equals
 * `parseMarkdown(src)`.
 */
export function parseGrowing(src: string, prev: MarkdownPrefix | null): { tokens: Token[]; prefix: MarkdownPrefix } {
  const text = src.replace(/\r\n?/g, '\n');
  // A reference definition changes links above it, even in a prefix lexed before it arrived.
  if (REFERENCE_DEFINITION.test(text)) return { tokens: parseMarkdown(text), prefix: EMPTY };
  const base = prev && text.startsWith(prev.prefix) ? prev : EMPTY;
  const rest = text.slice(base.prefix.length);
  const tokens = Lexer.lex(rest, { gfm: true });
  let cut = tokens.length - 1;
  while (cut >= 2 && !(tokens[cut - 1]!.type === 'space' && closedByBlank(tokens[cut - 2]!))) cut--;
  const fixed = cut >= 2 ? tokens.slice(0, cut) : [];
  const raw = fixed.map((t) => t.raw).join('');
  const prefix = raw && rest.startsWith(raw) ? { prefix: base.prefix + raw, tokens: [...base.tokens, ...visible(fixed)] } : base;
  return { tokens: [...base.tokens, ...visible(tokens)], prefix };
}
