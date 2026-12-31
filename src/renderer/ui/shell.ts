import { useComputed } from '@preact/signals';
import { html } from 'htm/preact';
import { Component, type ComponentType, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { WorktreeLoss } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import { CTX, reg, sorted, svc } from '../ctx.ts';
import { L, locale, T, tx } from '../i18n.ts';
import { baseOf, fmtWhen } from '../logic/format.ts';
import type { Item } from '../logic/transcript.ts';
import { segments } from '../logic/steps.ts';
import { buildTree, chainOf, crumbs, groupKey, type SessionMark, sessionMark, type TreeGroup, type TreeNode } from '../logic/tree.ts';
import type { ItemProps, MessageAction, SessionView, ViewProps } from '../types.ts';
import { Doing, Working } from './activity.ts';
import { Composer } from './composer.ts';
import { ErrorCard, FallbackItemView, Queued, UserItemView } from './items.ts';
import { Button, I, IC, IconButton, openMenu, Resizer, showInStuck, useEscape, useStickToBottom } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { Panel, PanelToggle } from './panels.ts';
import { hiddenTool, Steps } from './steps.ts';
import { collapsed, collapsedGroups, panelOpen, panelW, SIDE_W, sideW, sidebarHidden, sidebarOpen } from './state.ts';

/** The actions under a message; while the agent works only their place, so the chat does not move when that flips (re-renders alone then). */
function MessageActs({ it, s, acts }: ItemProps & { acts: Array<[string, MessageAction]> }): VNode {
  if (s.busy.value) return html`<div class="msg-acts"></div>`;
  // Not the second press of a double click: the first may have opened a branch, whose chat has the same button in the same place.
  return html`<div class="msg-acts">
    ${acts.map(([k, a]) => (a.component
      ? html`<${a.component} key=${k} it=${it} s=${s} />`
      : html`<${Button} key=${k} kind="quiet" icon=${a.icon} disabled=${a.enabled ? !a.enabled(s, it) : false} onClick=${(e: MouseEvent) => { if (e.detail < 2) a.run?.(s, it); }}>${tx(a.label)}<//>`))}
  </div>`;
}

/** The `ui.items` component of an item: `tool:<name>` or `custom:<customType>` first, then its kind. */
export function itemView(it: Item): ComponentType<ItemProps> | undefined {
  const items = reg('ui.items');
  const specific = it.kind === 'tool' ? `tool:${it.name}` : it.kind === 'custom' ? `custom:${it.customType}` : null;
  return (specific ? items.get(specific) : undefined) ?? items.get(it.kind);
}

export function ItemBody({ it, s }: ItemProps): VNode {
  const C = itemView(it);
  return C ? html`<${C} it=${it} s=${s} />` : html`<${FallbackItemView} it=${it} />`;
}

/** Renders one item only when the item object or the session changes. */
interface RowProps { it: Item; s: SessionView }
class ItemRow extends Component<RowProps> {
  override shouldComponentUpdate(next: RowProps): boolean {
    const p = this.props;
    return next.it !== p.it || next.s !== p.s;
  }
  override render(): VNode {
    const { it, s } = this.props;
    const body = html`<${ItemBody} it=${it} s=${s} />`;
    const acts = sorted(reg('ui.messageActions')).filter(([, a]) => a.kinds.includes(it.kind));
    if (!acts.length) return body;
    return html`<div class=${'msg-wrap ' + it.kind}>${body}<${MessageActs} it=${it} s=${s} acts=${acts} /></div>`;
  }
}

function Empty({ s }: ViewProps): VNode {
  const sessions = svc('sessions');
  const cards = sorted(reg('ui.empty'));
  return html`<div class="empty">
    <h2>${L('С чего начнём?', 'Where do we start?')}</h2>
    <p>${s.project.value
      ? L(`Агент работает в папке ${baseOf(s.project.value)}: читает и правит файлы, запускает команды.`, `The agent works in ${baseOf(s.project.value)}: it reads and edits files and runs commands.`)
      : L('Без папки: агент работает в своей пустой папке, она удаляется вместе с сессией.', 'No folder: the agent works in an empty folder of its own, deleted with the session.')}</p>
    ${cards.map(([k, c]) => html`<${c.component} key=${k} s=${s} />`)}
    ${sessions && html`<div class="chips">
      <${Button} icon=${IC.folder} onClick=${() => void sessions.newSession()}>${L('Открыть папку…', 'Open a folder…')}<//>
      ${s.project.value && html`<${Button} icon=${IC.chat} onClick=${() => void sessions.startIn(null)}>${L('Без папки', 'No folder')}<//>`}
    </div>`}
  </div>`;
}

function Now({ s }: ViewProps): VNode {
  const activity = s.activity.value;
  return html`<${Doing} activity=${activity} since=${s.tracker.startedAt} />`;
}

/** What goes on in the chat, under its last message; the line of the agent's steps says it itself (`steps`). */
function Progress({ s, steps }: ViewProps & { steps: boolean }): VNode | null {
  if (s.busy.value) {
    if (steps) return null;
    // pi does not report a dialog that closed itself (a timeout) or that its extension withdrew: then the chat goes on.
    const asked = s.t.value.items.at(-1);
    const asks = asked?.kind === 'ext-ui' && !asked.answer && asked.request['timeout'] === undefined;
    return asks ? html`<${Working} text=${L('Жду вашего ответа', 'Waiting for your answer')} />` : html`<${Working}><${Now} s=${s} /><//>`;
  }
  if (s.id !== null && !s.loaded.value) return null;
  if (s.status.value === 'starting') return html`<${Working} text=${L('Запускаю pi', 'Starting pi')} />`;
  if (s.sending.value) return html`<${Working} text=${L('Отправляю сообщение', 'Sending the message')} />`;
  return null;
}

const NewLine = (): VNode => html`<div class="new-line" role="separator" aria-label=${L('Новые сообщения', 'New messages')}><span>${L('Новое', 'New')}</span></div>`;

function Transcript({ s }: ViewProps): VNode {
  const [sent, setSent] = useState(0);
  // Whoever sends a message wants to see it and the answer, even from further up.
  useEffect(() => CTX.on('prompt/sent', ({ view }) => { if (view === s) setSent((n) => n + 1); }), [s]);
  const ref = useStickToBottom(true, s, sent);
  const t = s.t.value;
  const news = svc('seen').line(s).value;
  const col = useRef<HTMLDivElement>(null);
  // An opened session starts at its first new message, unless everything from there on fits on the screen.
  useLayoutEffect(() => {
    const line = col.current?.querySelector('.new-line');
    const scroller = col.current?.parentElement;
    if (line && scroller && col.current!.getBoundingClientRect().bottom - line.getBoundingClientRect().top > scroller.clientHeight) showInStuck(scroller, line);
  }, [s, s.loaded.value]);
  const parts = segments(t.items, hiddenTool);
  const atSteps = s.busy.value && parts.at(-1)?.kind === 'steps';
  const rows = parts.map((p, i) => (p.kind === 'item'
    ? html`<${ItemRow} key=${p.key} it=${p.item} s=${s} />`
    : html`<${Steps} key=${`${s.id}:${p.key}`} items=${p.items} stopped=${p.stopped} s=${s} live=${atSteps && i === parts.length - 1 && html`<${Now} s=${s} />`} />`));
  const newAt = news === null ? -1 : parts.findIndex((p) => (p.kind === 'item' ? p.item.id === news : p.items.some((it) => it.id === news)));
  if (newAt >= 0) rows.splice(newAt, 0, html`<${NewLine} key="new" />`);
  const loading = s.id !== null && !s.loaded.value && !s.loadError.value;
  return html`<div class="scroll" ref=${ref}><div class="col" ref=${col}>
    ${loading && html`<${Working} text=${L('Открываю сессию', 'Opening the session')} />`}
    ${t.items.length === 0 && !loading && !s.loadError.value && !s.outgoing.value ? html`<${Empty} s=${s} />` : rows}
    ${s.loadError.value && html`<${ErrorCard} error=${s.loadError.value} s=${s} />`}
    ${s.outgoing.value && html`<div class="outgoing"><${UserItemView} it=${s.outgoing.value} s=${s} /></div>`}
    <${Progress} s=${s} steps=${atSteps} />
    <${Queued} s=${s} />
  </div></div>`;
}

/** Inline title editor of a sidebar row: Enter or leaving the field saves, Esc cancels; switching to another app keeps it open. */
function RenameField({ id, title, done }: { id: string; title: string; done: () => void }): VNode {
  const sessions = svc('sessions');
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(title);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    // From the field: the state may be a render behind the last key.
    const name = ref.current?.value.trim() ?? '';
    done();
    if (save && name && name !== title) void sessions.rename(id, name);
  };
  const finishByKey = (save: boolean) => {
    const row = ref.current?.closest('.sess-row');
    finish(save);
    requestAnimationFrame(() => row?.querySelector<HTMLElement>('.sess')?.focus());
  };
  useEscape(() => finishByKey(false));
  return html`<input class="sess-rename" ref=${ref} value=${value} onInput=${(e: Event) => setValue((e.target as HTMLInputElement).value)} maxLength=${200} aria-label=${L('Название сессии', 'Session title')}
    onKeyDown=${(e: KeyboardEvent) => {
      if (e.isComposing || e.key !== 'Enter') return;
      finishByKey(true);
      e.preventDefault();
      e.stopPropagation();
    }}
    onBlur=${() => { if (document.hasFocus()) finish(true); }} />`;
}

/** As in styles.css: the sidebar lies over the chat instead of beside it. */
const NARROW = '(max-width: 760px)';

/** The same button in the sidebar's top strip and, while the sidebar is away, in the top bar: the focus follows it. */
function SidebarToggle({ show }: { show?: boolean }): VNode {
  const toggle = () => {
    if (matchMedia(NARROW).matches) {
      sidebarOpen.value = !!show; // Sidebar moves the focus.
      return;
    }
    sidebarHidden.value = !show;
    // Not `refocus`: this button stays in the page and keeps the focus until the next layout.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(show ? '.side-hide' : '.side-show')?.focus());
  };
  return html`<${IconButton} cls=${show ? 'side-show' : 'side-hide'} icon=${IC.sidebar} label=${show ? L('Показать боковую панель', 'Show sidebar') : L('Скрыть боковую панель', 'Hide sidebar')} onClick=${toggle} />`;
}

/** The question before a deletion comes after this long at the latest, whether the worktrees could be checked or not. */
const LOSS_WAIT_MS = 5000;

/** Told before sessions are deleted whose worktrees have work that is nowhere else. */
function lossText({ files, commits, unknown }: WorktreeLoss): string {
  const lost = [files && L('незакоммиченные файлы', 'uncommitted files'), commits && L('коммиты, которых нет в других ветках', 'commits that no other branch has')].filter(Boolean).join(L(' и ', ' and '));
  const known = lost && L(` Вместе с worktree удалятся ${lost}.`, ` The worktree will be deleted too, with ${lost}.`);
  if (!unknown) return known;
  return known + (known
    ? L(' Не все worktree удалось проверить: в них тоже могут быть незакоммиченные файлы и коммиты.', ' Not every worktree could be checked: others may have uncommitted files and commits too.')
    : L(' Worktree тоже удалится, а проверить, есть ли в нём незакоммиченные файлы и коммиты, не удалось.', ' The worktree will be deleted too; it could not be checked for uncommitted files and commits.'));
}

function Sidebar(): VNode {
  const sessions = svc('sessions');
  const tree = useComputed(() => buildTree(sessions.list.value, sessions.activeId.value, collapsed.value, collapsedGroups.value));
  const [renaming, setRenaming] = useState<string | null>(null);
  const byId = sessions.byId.value;
  const activeId = sessions.activeId.value;
  const seen = svc('seen');
  const groups = tree.value;
  const now = Date.now();
  const closeOver = () => { sidebarOpen.value = false; };
  useEscape(closeOver, sidebarOpen.value);
  const side = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!sidebarOpen.value) return;
    const el = side.current!;
    const before = document.activeElement as HTMLElement | null;
    (el.querySelector<HTMLElement>('.sess.on') ?? el.querySelector<HTMLElement>('.side-act'))?.focus();
    // In a wider window it covers nothing (styles.css).
    const narrow = matchMedia(NARROW);
    narrow.addEventListener('change', closeOver);
    return () => {
      narrow.removeEventListener('change', closeOver);
      if (el.contains(document.activeElement)) before?.focus();
    };
  }, [sidebarOpen.value]);
  const toggle = (sig: typeof collapsed, id: string) => {
    const n = new Set(sig.value);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    sig.value = n;
  };
  const asking = useRef<string[] | null>(null);
  const removeSessions = async (ids: string[], title: string, text: string) => {
    asking.current = ids;
    // git may take long: a sandbox's container starts for it, after an update of the app with a new image.
    const r = await Promise.race([call('sessions.worktreeLoss', { sessionIds: ids }), new Promise<null>((resolve) => { setTimeout(() => resolve(null), LOSS_WAIT_MS); })]);
    // A question asked meanwhile must not turn into this one under the pointer.
    if (asking.current !== ids || confirmAsk.value) return;
    const loss = lossText(r?.ok ? r.value : { files: false, commits: false, unknown: true });
    confirmAsk.value = { title, text: `${text}${loss} ${L('Это нельзя отменить.', 'This cannot be undone.')}`, ok: L('Удалить', 'Delete'), run: () => sessions.remove(ids) };
  };
  const sessionMenu = (e: MouseEvent, id: string) => {
    const title = sessions.title(id);
    openMenu(e, title, [
      { label: T('Переименовать', 'Rename'), icon: IC.pencil, run: () => setRenaming(id) },
      { label: T('Удалить', 'Delete'), icon: IC.trash, danger: true, run: () => void removeSessions([id], L('Удалить сессию?', 'Delete the session?'),
        L(`«${title}» и её файл будут удалены с диска.`, `"${title}" and its file will be deleted from disk.`)) },
    ]);
  };
  const markOf = (id: string) => sessionMark(byId.get(id)!.status, seen.unread(id));
  const dot = (mark: SessionMark) => html`<span class=${'dot ' + mark} role=${mark === 'unread' ? 'img' : null} aria-label=${mark === 'unread' ? L('Новый ответ', 'New reply') : null}></span>`;
  const row = (n: TreeNode) => {
    const x = byId.get(n.id)!;
    const title = sessions.title(n.id);
    const on = n.id === activeId;
    const parent = n.metaParent ? sessions.title(n.metaParent) : null;
    const edit = renaming === n.id;
    const dotView = dot(markOf(n.id));
    return html`<div class=${'sess-row' + (edit ? ' editing' : '')} onContextMenu=${edit ? null : (e: MouseEvent) => sessionMenu(e, n.id)}>
      ${n.hasKids
        ? html`<button class="sess-tog" aria-expanded=${n.open} aria-label=${(n.open ? L('Свернуть ветки ', 'Collapse branches of ') : L('Показать ветки ', 'Show branches of ')) + title} onClick=${() => toggle(collapsed, n.id)}><${I} d=${IC.chev} cls=${n.open ? 'rot' : ''} /></button>`
        : html`<span class="sess-tog"></span>`}
      ${edit
        ? html`<div class=${'sess' + (on ? ' on' : '')}>${dotView}<${RenameField} id=${n.id} title=${x.name ?? title} done=${() => setRenaming(null)} /></div>`
        : html`<button class=${'sess' + (on ? ' on' : '')} aria-current=${on ? 'page' : null} data-tip=${title} onClick=${() => sessions.select(n.id)}>
        ${dotView}
        <span class="sess-main"><span class="sess-t">${title}</span>
          ${parent && html`<span class="sess-meta">↳ ${L('от', 'from')} «${parent}»</span>`}</span>
        ${n.hasKids && !n.open
          ? html`<span class="sess-n" role="img" aria-label=${L('Скрытых веток: ', 'Hidden branches: ') + n.descendants} data-tip=${L('Скрытых веток: ', 'Hidden branches: ') + n.descendants}>${n.descendants}</span>`
          : html`<span class="sess-w">${x.persisted ? fmtWhen(x.modifiedAt, now, locale.value) : ''}</span>`}
      </button>
      <${IconButton} mini cls="sess-more" icon=${IC.more} label=${L('Действия: ', 'Actions: ') + title} tip=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${(e: MouseEvent) => sessionMenu(e, n.id)} />`}
    </div>`;
  };
  const render = (nodes: TreeNode[]): VNode[] => nodes.map((n) => html`<div class="sess-node" key=${n.id}>${row(n)}${n.children.length > 0 ? html`<div class="sess-kids">${render(n.children)}</div>` : null}</div>`);
  const group = (g: TreeGroup) => {
    const name = g.kind === 'nofolder' ? L('Без папки', 'No folder') : baseOf(g.key);
    const project = g.kind === 'nofolder' ? null : g.key;
    const ids = sessions.list.value.filter((x) => groupKey(x) === g.key).map((x) => x.id);
    // Collapsed, it still shows the active session.
    const marks = new Set(g.open ? [] : ids.filter((id) => id !== activeId).map(markOf));
    const newHere = () => sessions.newDraft(project);
    const removeAll = () => {
      void removeSessions(ids, L(`Удалить сессии «${name}»?`, `Delete the sessions of "${name}"?`), project
        ? L(`Сессий: ${ids.length}. Их файлы будут удалены с диска, папка проекта останется.`, `Sessions: ${ids.length}. Their files will be deleted from disk; the project folder stays.`)
        : L(`Сессий: ${ids.length}. Их файлы и папки будут удалены с диска.`, `Sessions: ${ids.length}. Their files and folders will be deleted from disk.`));
    };
    const groupMenu = (e: MouseEvent) => openMenu(e, name, [
      { label: T('Новая сессия', 'New session'), icon: IC.plus, run: newHere },
      { label: T('Удалить все сессии', 'Delete all sessions'), icon: IC.trash, danger: true, run: removeAll },
    ]);
    return html`<div class=${'grp' + (g.open ? '' : ' shut')} key=${g.key}>
      <div class="grp-h" data-tip=${project} onContextMenu=${groupMenu}>
        <button class="grp-tog" aria-expanded=${g.open} aria-label=${(g.open ? L('Свернуть ', 'Collapse ') : L('Развернуть ', 'Expand ')) + name + (marks.has('unread') ? L(', новый ответ', ', new reply') : '')} onClick=${() => toggle(collapsedGroups, g.key)}>
          <span class="grp-n">${name}</span><${I} d=${IC.chev} cls=${g.open ? 'rot' : ''} />
          ${(['running', 'waiting', 'unread'] as const).filter((m) => marks.has(m)).map(dot)}
        </button>
        <${IconButton} mini cls="grp-b" icon=${IC.more} label=${L('Действия: ', 'Actions: ') + name} tip=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${groupMenu} />
        <${IconButton} mini cls="grp-b" icon=${IC.plus} label=${L('Новая сессия в ', 'New session in ') + name} tip=${L('Новая сессия', 'New session')} onClick=${newHere} />
      </div>
      ${render(g.nodes)}
    </div>`;
  };
  const links = sorted(reg('ui.sidebar'));
  return html`<aside class="side" ref=${side}>
    <div class="side-top">
      <${SidebarToggle} />
      ${links.filter(([, l]) => l.place === 'head').map(([k, l]) => html`<${IconButton} key=${k} cls=${'side-' + k} icon=${l.icon} label=${tx(l.label)} onClick=${l.run} />`)}
    </div>
    <${Resizer} side="r" sig=${sideW} lim=${SIDE_W} label=${L('Ширина боковой панели', 'Sidebar width')} />
    <div class="side-acts">
      <button class="side-act" onClick=${() => sessions.newDraft(null)} data-tip=${L('Пустой чат: папку и модель можно выбрать под полем ввода', 'An empty chat: pick the folder and model under the input')}><${I} d=${IC.plus} />${L('Новая сессия', 'New session')}</button>
      ${links.filter(([, l]) => l.place === 'top').map(([k, l]) => html`<button key=${k} class="side-act" onClick=${l.run}><${I} d=${l.icon} />${tx(l.label)}${l.hint && html`<span class="side-hint">${l.hint}</span>`}</button>`)}
    </div>
    <nav class="sess-list" aria-label=${L('Сессии', 'Sessions')}>
      ${groups.map(group)}
      ${groups.length === 0 && html`<div class="side-empty">${L('Сессий пока нет.', 'No sessions yet.')}</div>`}
    </nav>
  </aside>`;
}

function Crumbs({ s }: ViewProps): VNode {
  const sessions = svc('sessions');
  const [full, setFull] = useState(false);
  useEffect(() => setFull(false), [s.id]);
  const chain = chainOf(s.id, sessions.byId.value);
  const title = sessions.title(s.id);
  if (chain.length < 2) return html`<h1 class="tt">${title}</h1>`;
  const shown = crumbs(chain, full);
  const hidden = chain.slice(1, -2).map((y) => sessions.title(y.id)).join(' › ');
  return html`<nav class="crumbs" aria-label=${L('Путь ветки', 'Branch path')}>
    ${shown.map((x, i) => html`${i > 0 && html`<span class="crumb-sep" aria-hidden="true">›</span>`}${x === null
      ? html`<button class="crumb" aria-label=${L('Показать скрытые: ', 'Show hidden: ') + hidden} data-tip=${hidden} onClick=${() => setFull(true)}>…</button>`
      : x.id === s.id ? html`<h1 class="tt crumb-cur" aria-current="page" data-tip=${title}>${title}</h1>`
      : html`<button class="crumb" data-tip=${sessions.title(x.id)} onClick=${() => sessions.select(x.id)}>${sessions.title(x.id)}</button>`}`)}
  </nav>`;
}

function TopBar({ s }: ViewProps): VNode {
  return html`<header class="top">
    <${SidebarToggle} show />
    <div class="top-title"><${Crumbs} s=${s} /></div>
    ${!panelOpen.value && html`<${PanelToggle} s=${s} />`}
  </header>`;
}

export function App(): VNode {
  const sessions = svc('sessions');
  const s = sessions.active.value;
  return html`<div class=${'shell' + (panelOpen.value ? ' with-panel' : '') + (sidebarOpen.value ? ' side-open' : '') + (sidebarHidden.value ? ' side-hidden' : '')} style=${{ '--side-w': `${sideW.value}px`, '--panel-w': `${panelW.value}px` }}>
    <${Sidebar} />
    <main class="main"><${TopBar} s=${s} /><${Transcript} s=${s} /><${Composer} s=${s} /></main>
    ${panelOpen.value && html`<${Panel} s=${s} />`}
    <div class="scrim" onClick=${() => { sidebarOpen.value = false; }}></div>
    ${sorted(reg('ui.overlays')).map(([k, o]) => html`<${o.component} key=${k} />`)}
  </div>`;
}
