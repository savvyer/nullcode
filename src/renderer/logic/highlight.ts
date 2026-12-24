/** Colors for code in a diff: enough of each language to tell comments, strings and names apart, from the lines a diff has. */
export type TokenKind = 'com' | 'str' | 'num' | 'kw' | 'type' | 'fn' | 'prop';
/** `kind` is null for plain text. */
export interface Token { text: string; kind: TokenKind | null }

export interface Language {
  words: ReadonlySet<string>;
  /** Starts a comment to the end of the line. */
  line?: RegExp;
  block?: readonly [open: string, close: string];
  /** Strings that go on over line ends. */
  long?: readonly string[];
  /** `<tag attr="">`. */
  markup?: boolean;
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));
const C_BLOCK = ['/*', '*/'] as const;
const JS = words('abstract any as asserts async await boolean break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace never new null number object of private protected public readonly return satisfies set static string super switch symbol this throw true try type typeof undefined unique unknown using var void while with yield');
const C_LIKE = words('abstract alignas alignof as async auto await base bool boolean break byte case catch chan char class const constexpr continue crate decimal def default defer delegate delete do double dyn else enum event explicit export extends extern false final finally float fn for foreach friend fun func function go goto guard if impl implements import in inline inout int interface internal is lambda let lock long loop match mod module move mut mutating namespace new nil noexcept null nullptr object operator out override package params private protected protocol pub public range readonly ref register return sealed select self short signed sizeof static strictfp string struct super switch synchronized template this throw throws trait transient true try type typedef typename union unsafe unsigned use using val var virtual void volatile when where while yield');
const PYTHON = words('and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return self True try while with yield');
const SHELL = words('alias break case continue declare do done elif else esac eval exec exit export fi for function if in local readonly return select set shift source then trap unset until while');
const RUBY = words('alias and begin break case class def do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield');
const SQL = words('add all alter and as asc between by case column create default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references right select set table then union unique update values view when where with');

const js: Language = { words: JS, line: /\/\//y, block: C_BLOCK, long: ['`'] };
const c: Language = { words: C_LIKE, line: /\/\//y, block: C_BLOCK };
const hash = (w: ReadonlySet<string>, more: Partial<Language> = {}): Language => ({ words: w, line: /#/y, ...more });
const markup: Language = { words: new Set(), block: ['<!--', '-->'], markup: true };
const css: Language = { words: words('important'), block: C_BLOCK };

const BY_EXTENSION: ReadonlyMap<string, Language> = new Map(Object.entries({
  'js jsx mjs cjs ts tsx mts cts': js,
  'c h cc cpp cxx hpp hh m mm java kt kts swift cs rs php scala dart groovy proto': c,
  go: { ...c, long: ['`'] },
  'py pyi': hash(PYTHON, { long: ['"'.repeat(3), "'".repeat(3)] }),
  'sh bash zsh fish': hash(SHELL),
  'rb rake': hash(RUBY),
  'yml yaml toml ini conf env dockerfile makefile mk': hash(words('true false null yes no on off')),
  'json jsonc json5': { words: words('true false null'), line: /\/\//y, block: C_BLOCK },
  'html htm xml svg vue svelte plist': markup,
  'css scss less': css,
  sql: { words: SQL, line: /--/y, block: C_BLOCK },
} satisfies Record<string, Language>).flatMap(([names, language]) => names.split(' ').map((name) => [name, language] as const)));

/** The language of a file by its name; null for one shown plain. */
export function languageOf(path: string): Language | null {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return BY_EXTENSION.get(name.slice(name.lastIndexOf('.') + 1)) ?? null;
}

/** What an earlier line left open. */
export type Open = { close: string; kind: 'com' | 'str' } | null;

/** Longer lines are minified code or data. */
const MAX_LINE = 2000;
const SHORT_STRING = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/y;
const NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*/y;
const NAME = /[\p{L}_$@][\p{L}\p{N}_$]*/uy;
const CSS_NAME = /[@.#]?-?[\p{L}_][\p{L}\p{N}_-]*/uy;
const TAG = /<\/?[\w:.-]+|\/?>/y;

/** The tokens of one line, and what it leaves open for the next. */
export function tokenize(line: string, language: Language, open: Open): { tokens: Token[]; open: Open } {
  if (line.length > MAX_LINE) return { tokens: [{ text: line, kind: null }], open: null };
  const tokens: Token[] = [];
  let at = 0;
  const push = (end: number, kind: TokenKind | null) => {
    const text = line.slice(at, end);
    const last = tokens.at(-1);
    if (last && last.kind === kind) last.text += text;
    else if (text) tokens.push({ text, kind });
    at = end;
  };
  const match = (re: RegExp): string | null => {
    re.lastIndex = at;
    return re.exec(line)?.[0] ?? null;
  };
  /** Up to the end of what is open; true when it goes on after this line. */
  const through = (close: string, kind: 'com' | 'str', from: number): boolean => {
    let end = line.indexOf(close, from);
    while (kind === 'str' && end > 0 && line[end - 1] === '\\') end = line.indexOf(close, end + 1);
    push(end < 0 ? line.length : end + close.length, kind);
    return end < 0;
  };
  if (open && through(open.close, open.kind, 0)) return { tokens, open };
  while (at < line.length) {
    const { block, long } = language;
    if (block && line.startsWith(block[0], at)) {
      if (through(block[1], 'com', at + block[0].length)) return { tokens, open: { close: block[1], kind: 'com' } };
      continue;
    }
    // `#` within a word or an address starts nothing.
    if (language.line && match(language.line) && (at === 0 || !/[\w:$&]/.test(line[at - 1]!))) {
      push(line.length, 'com');
      break;
    }
    const quote = long?.find((q) => line.startsWith(q, at));
    if (quote) {
      if (through(quote, 'str', at + quote.length)) return { tokens, open: { close: quote, kind: 'str' } };
      continue;
    }
    // An apostrophe in the text between tags is no string.
    const string = language.markup && line[at] === "'" ? null : match(SHORT_STRING);
    if (string) {
      push(at + string.length, /^\s*:/.test(line.slice(at + string.length)) && language.words.has('null') ? 'prop' : 'str');
      continue;
    }
    if (language.markup) {
      const tag = match(TAG);
      if (tag) {
        push(at + tag.length, 'kw');
        continue;
      }
      const attribute = match(/[\w:@.-]+(?==)/y);
      const text = attribute ?? match(/[^\s<>="'/]+/y);
      push(at + (text?.length ?? 1), attribute ? 'prop' : null);
      continue;
    }
    const name = match(language === css ? CSS_NAME : NAME);
    if (name) {
      const rest = line.slice(at + name.length);
      const word = language.words === SQL ? name.toLowerCase() : name;
      const kind = language.words.has(word) && !/^\s*\??:(?!:)/.test(rest) ? 'kw' : /^\s*\(/.test(rest) ? 'fn' : /^\??:(?!:)/.test(rest) ? 'prop' : /^[.#@]/.test(name) ? 'kw' : /^\p{Lu}/u.test(name) && language.words !== SQL ? 'type' : null;
      push(at + name.length, kind);
      continue;
    }
    const number = match(NUMBER);
    if (number) {
      push(at + number.length, 'num');
      continue;
    }
    push(at + (line.codePointAt(at)! > 0xffff ? 2 : 1), null);
  }
  return { tokens, open: null };
}

/** A line cut into pieces of one color, each wholly inside or outside of `marks`. */
export function pieces(tokens: readonly Token[], marks: ReadonlyArray<readonly [number, number]>): Array<Token & { marked: boolean }> {
  const out: Array<Token & { marked: boolean }> = [];
  let start = 0;
  for (const { text, kind } of tokens) {
    const cuts = [0, text.length, ...marks.flat().map((m) => m - start).filter((m) => m > 0 && m < text.length)].sort((a, b) => a - b);
    for (let i = 1; i < cuts.length; i++) {
      const [from, to] = [cuts[i - 1]!, cuts[i]!];
      if (to > from) out.push({ text: text.slice(from, to), kind, marked: marks.some(([a, b]) => a <= start + from && start + to <= b) });
    }
    start += text.length;
  }
  return out;
}
