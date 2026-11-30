/**
 * Sidebar structure: sessions grouped by project, branches nested under their parent with the
 * indentation capped at two levels (deeper branches stay at level 2 and name their parent in a
 * meta line), collapse state with hidden-branch counts, auto-expansion along the active session's
 * path, collapsed groups that keep only the active session, and the breadcrumb chain of the title.
 */

/** What the tree needs from a session summary. */
export interface TreeSession {
  id: string;
  parentId: string | null;
  /** Folder the session is grouped under. */
  project: string;
  kind: 'project' | 'chat';
  createdAt: string;
  modifiedAt: string;
}

/** One sidebar row. Nodes at depth 0 and 1 nest their children; deeper ones list descendants as siblings. */
export interface TreeNode {
  id: string;
  /** Real branch depth (0 = root). The visual indent is `min(depth, 2)`. */
  depth: number;
  hasKids: boolean;
  open: boolean;
  /** All descendants, shown as a badge while collapsed. */
  descendants: number;
  /** Parent id for the "↳ от «Parent»" meta line (depth > 2 only). */
  metaParent: string | null;
  /** Rendered inside this row's nested block. */
  children: TreeNode[];
}

/** A project group (or the folderless chats). */
export interface TreeGroup {
  /** Project folder, or `chat` for folderless chats. */
  key: string;
  kind: 'project' | 'chat';
  /** False when the user collapsed the group: `nodes` then holds only the active session, as a leaf. */
  open: boolean;
  nodes: TreeNode[];
}

/** Indentation stops at this depth. */
export const MAX_INDENT = 2;

/**
 * Chain from the root ancestor down to a session (unknown parents end the chain; cycles stop it).
 * @param id Session id.
 * @param byId Sessions by id.
 * @returns Sessions root first; empty when `id` is unknown.
 */
export function chainOf<S extends { id: string; parentId: string | null }>(id: string | null, byId: ReadonlyMap<string, S>): S[] {
  const out: S[] = [];
  const seen = new Set<string>();
  for (let x = id ? byId.get(id) : undefined; x && !seen.has(x.id); x = x.parentId ? byId.get(x.parentId) : undefined) {
    seen.add(x.id);
    out.unshift(x);
  }
  return out;
}

/**
 * Builds the sidebar groups.
 * @param sessions All sessions.
 * @param activeId Current session (its ancestors are expanded even if collapsed).
 * @param collapsed Ids the user collapsed.
 * @param collapsedGroups Group keys the user collapsed.
 * @returns Groups ordered by their latest activity; roots newest first, branches oldest first.
 */
export function buildTree(sessions: TreeSession[], activeId: string | null, collapsed: ReadonlySet<string>, collapsedGroups: ReadonlySet<string> = new Set()): TreeGroup[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const time = new Map(sessions.map((s) => [s.id, { created: Date.parse(s.createdAt), modified: Date.parse(s.modifiedAt) }]));
  const kids = new Map<string | null, TreeSession[]>();
  for (const s of sessions) {
    const parent = s.parentId && s.parentId !== s.id && byId.has(s.parentId) ? s.parentId : null;
    const list = kids.get(parent) ?? [];
    list.push(s);
    kids.set(parent, list);
  }
  for (const [parent, list] of kids) {
    list.sort((a, b) => (parent === null ? time.get(b.id)!.modified - time.get(a.id)!.modified : time.get(a.id)!.created - time.get(b.id)!.created));
  }
  const activeChain = chainOf(activeId, byId);
  const activePath = new Set(activeChain.map((s) => s.id));
  // Descendant counts, bottom-up in one walk (a cycle among parents is counted once).
  const descendants = new Map<string, number>();
  const count = (id: string, seen: Set<string>): number => {
    const known = descendants.get(id);
    if (known !== undefined) return known;
    seen.add(id);
    let n = 0;
    for (const k of kids.get(id) ?? []) if (!seen.has(k.id)) n += 1 + count(k.id, seen);
    descendants.set(id, n);
    return n;
  };
  const latest = new Map<string, number>();
  const visited = new Set<string>();
  const node = (s: TreeSession, depth: number): TreeNode[] => {
    if (visited.has(s.id)) return [];
    visited.add(s.id);
    const children = kids.get(s.id) ?? [];
    const open = children.length > 0 && (!collapsed.has(s.id) || (activePath.has(s.id) && s.id !== activeId));
    const self: TreeNode = {
      id: s.id,
      depth,
      hasKids: children.length > 0,
      open,
      descendants: count(s.id, new Set()),
      metaParent: depth > MAX_INDENT ? s.parentId : null,
      children: [],
    };
    const below = open ? children.flatMap((k) => node(k, depth + 1)) : [];
    if (depth < MAX_INDENT) {
      self.children = below;
      return [self];
    }
    return [self, ...below];
  };
  const groupKey = (s: TreeSession) => (s.kind === 'chat' ? 'chat' : s.project);
  const activeRoot = activeChain[0];
  const groups = new Map<string, TreeGroup>();
  for (const root of kids.get(null) ?? []) {
    const key = groupKey(root);
    let group = groups.get(key);
    if (!group) {
      const open = !collapsedGroups.has(key);
      const active = !open && activeId && activeRoot && groupKey(activeRoot) === key
        ? [{ id: activeId, depth: 0, hasKids: false, open: false, descendants: 0, metaParent: null, children: [] }]
        : [];
      group = { key, kind: root.kind, open, nodes: active };
      groups.set(key, group);
    }
    if (group.open) group.nodes.push(...node(root, 0));
    latest.set(key, Math.max(latest.get(key) ?? 0, time.get(root.id)!.modified || 0));
  }
  return [...groups.values()].sort((a, b) => (latest.get(b.key) ?? 0) - (latest.get(a.key) ?? 0));
}

/**
 * Breadcrumbs of a branch chain: the whole chain up to 4 entries, otherwise the root, an
 * ellipsis (null) and the last two.
 * @param chain Root-first chain.
 * @param expanded The user clicked the ellipsis.
 * @returns Entries with null for the ellipsis.
 */
export function crumbs<S>(chain: S[], expanded: boolean): Array<S | null> {
  if (expanded || chain.length <= 4) return chain;
  return [chain[0]!, null, ...chain.slice(-2)];
}
