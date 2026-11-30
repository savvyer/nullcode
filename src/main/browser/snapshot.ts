/**
 * Formats CDP `Accessibility.getFullAXTree` nodes as the text `browser_snapshot` returns. Pure.
 *
 * One line per element: `- role "name" [state…] [ref=e12]: value`, indented by depth. A ref is
 * `e` plus the element's backend DOM node id, which stays the same while the element exists, so
 * refs from an older snapshot still work until the element is gone. Ignored and purely structural
 * nodes (`generic`, `none`) are left out and their children move up; text nodes print as
 * `- text "…"` unless they repeat the name of the element around them.
 */

/** A node of `Accessibility.getFullAXTree`, as far as it is used here. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** Longest snapshot text; the rest is cut with a note. */
export const MAX_SNAPSHOT_CHARS = 60_000;
const MAX_NAME = 200;

const SKIPPED = new Set(['InlineTextBox', 'LineBreak']);
const STRUCTURAL = new Set(['generic', 'none', 'presentation', 'GenericContainer', 'Section', 'Iframe']);
/** The document itself: its title comes with the tool's reply. */
const ROOTS = new Set(['RootWebArea', 'WebArea']);
const STATES = ['focused', 'disabled', 'checked', 'pressed', 'selected', 'expanded', 'required', 'invalid', 'readonly', 'modal', 'level'];
const VALUED = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'progressbar', 'meter', 'scrollbar', 'TextField']);

/** The ref of a backend DOM node id. */
export const refOf = (backendNodeId: number): string => `e${backendNodeId}`;

/** Whether text is a ref (`e12`). */
export const isRef = (text: string): boolean => /^e\d{1,12}$/.test(text.trim());

/**
 * The backend DOM node id of a ref.
 * @returns The id; throws for text that is no ref.
 */
export function parseRef(ref: string): number {
  const m = /^e(\d{1,12})$/.exec(ref.trim());
  if (!m) throw new Error(`"${ref}" is not a ref; take one from browser_snapshot (like e12)`);
  return Number(m[1]);
}

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const clip = (s: string): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > MAX_NAME ? `${one.slice(0, MAX_NAME)}…` : one;
};
const quote = (s: string): string => JSON.stringify(s);

/**
 * The snapshot text.
 * @param nodes All nodes of the tree, root first.
 * @returns Lines, or a note when the page has no content.
 */
export function formatSnapshot(nodes: readonly AxNode[]): string {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
  if (!root) return '(empty page)';
  const lines: string[] = [];
  let size = 0;
  let cut = false;
  const push = (line: string) => {
    if (cut) return;
    if (size + line.length + 1 > MAX_SNAPSHOT_CHARS) {
      cut = true;
      return;
    }
    lines.push(line);
    size += line.length + 1;
  };
  const visit = (node: AxNode, depth: number, aroundName: string, seen: Set<string>) => {
    if (cut || seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const role = text(node.role?.value);
    if (SKIPPED.has(role)) return;
    const name = clip(text(node.name?.value));
    const children = (node.childIds ?? []).map((id) => byId.get(id)).filter((c): c is AxNode => !!c);
    if (role === 'StaticText') {
      if (name && name !== aroundName) push(`${'  '.repeat(depth)}- text ${quote(name)}`);
      return;
    }
    if (node.ignored || ROOTS.has(role) || (STRUCTURAL.has(role) && !name) || !role) {
      for (const child of children) visit(child, depth, aroundName, seen);
      return;
    }
    const states: string[] = [];
    for (const p of node.properties ?? []) {
      if (!STATES.includes(p.name)) continue;
      const v = p.value?.value;
      if (v === false || v === 'false' || v === undefined || v === '') continue;
      states.push(v === true || v === 'true' ? p.name : `${p.name}=${text(v)}`);
    }
    const value = VALUED.has(role) ? clip(text(node.value?.value)) : '';
    let line = `${'  '.repeat(depth)}- ${role}`;
    if (name) line += ` ${quote(name)}`;
    for (const s of states) line += ` [${s}]`;
    if (node.backendDOMNodeId !== undefined) line += ` [ref=${refOf(node.backendDOMNodeId)}]`;
    if (value) line += `: ${quote(value)}`;
    push(line);
    for (const child of children) visit(child, depth + 1, name, seen);
  };
  visit(root, 0, '', new Set());
  if (lines.length === 0) return '(empty page)';
  if (cut) lines.push(`[snapshot cut at ${MAX_SNAPSHOT_CHARS} characters; use browser_evaluate or browser_screenshot for the rest]`);
  return lines.join('\n');
}
