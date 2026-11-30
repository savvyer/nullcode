/**
 * Shell layout (owns no feature; reads every registry): sidebar with sessions by project and the
 * branch tree, top bar with the branch path and side-panel tabs, transcript, composer, right
 * panel, overlays.
 */
import { useComputed } from '@preact/signals';
import { html } from 'htm/preact';
import { Component, type ComponentType, type VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, T, tx } from '../i18n.ts';
import { baseOf, fmtWhen } from '../logic/format.ts';
import type { Item } from '../logic/transcript.ts';
import { buildTree, chainOf, crumbs, type TreeGroup, type TreeNode } from '../logic/tree.ts';
import type { ItemProps, MessageAction, SessionView, ViewProps } from '../types.ts';
import { Composer } from './composer.ts';
import { I, IC } from './icons.ts';
import { ErrorCard, FallbackItemView } from './items.ts';
import { openMenu } from './menu.ts';
import { confirmAsk } from './modals.ts';
import { closePanel, collapsed, collapsedGroups, PANEL_W, panel, panelMax, panelOpen, panelW, SIDE_W, sideW, sidebarOpen, togglePanel } from './state.ts';
import { Resizer } from './widgets.ts';

/** The actions under a message; hidden while the agent works (re-renders alone when that flips). */
function MessageActs({ it, s, acts }: ItemProps & { acts: Array<[string, MessageAction]> }): VNode | null {
  if (s.busy.value) return null;
  return html`<div class="msg-acts">
    ${acts.map(([k, a]) => (a.component
      ? html`<${a.component} key=${k} it=${it} s=${s} />`
      : html`<button key=${k} class="msg-act" title=${tx(a.label)} disabled=${a.enabled ? !a.enabled(s, it) : false} onClick=${() => a.run?.(s, it)}>${a.icon && html`<${I} d=${a.icon} />`}${tx(a.label)}</button>`))}
  </div>`;
}

/** The `ui.items` component of an item: `tool:<name>` or `custom:<customType>` first, then its kind. */
export function itemView(it: Item): ComponentType<ItemProps> | undefined {
  const items = reg('ui.items');
  const specific = it.kind === 'tool' ? `tool:${it.name}` : it.kind === 'custom' ? `custom:${it.customType}` : null;
  return (specific ? items?.get(specific) : undefined) ?? items?.get(it.kind);
}

/** An item through its `ui.items` component, or the fallback view when none is registered. */
export function ItemBody({ it, s }: ItemProps): VNode {
  const C = itemView(it);
  return C ? html`<${C} it=${it} s=${s} />` : html`<${FallbackItemView} it=${it} />`;
}

/** Renders one item only when the item object, the session or a registry changes. */
interface RowProps { it: Item; s: SessionView; items: unknown; acts: unknown }
class ItemRow extends Component<RowProps> {
  override shouldComponentUpdate(next: RowProps): boolean {
    const p = this.props;
    return next.it !== p.it || next.s !== p.s || next.items !== p.items || next.acts !== p.acts;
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
      : L('Просто чат: модель отвечает без доступа к файлам и командам.', 'Just chat: the model answers without access to files or commands.')}</p>
    ${cards.map(([k, c]) => html`<${c.component} key=${k} s=${s} />`)}
    ${sessions && html`<div class="chips">
      <button class="btn" onClick=${() => void sessions.newSession()}><${I} d=${IC.folder} />${L('Открыть папку…', 'Open a folder…')}</button>
      ${s.project.value && html`<button class="btn" onClick=${() => void sessions.startIn(null)}><${I} d=${IC.chat} />${L('Просто чат', 'Just chat')}</button>`}
    </div>`}
  </div>`;
}

function Transcript({ s }: ViewProps): VNode {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let stick = true;
    const onScroll = () => { stick = el.scrollHeight - el.scrollTop - el.clientHeight < 90; };
    el.addEventListener('scroll', onScroll);
    const mo = new MutationObserver(() => { if (stick) el.scrollTop = el.scrollHeight; });
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    el.scrollTop = el.scrollHeight;
    return () => {
      mo.disconnect();
      el.removeEventListener('scroll', onScroll);
    };
  }, [s]);
  const t = s.t.value;
  const busy = s.busy.value;
  const itemsReg = reg('ui.items')?.entries.value;
  const actsReg = reg('ui.messageActions')?.entries.value;
  const loading = s.id !== null && !s.loaded.value && !s.loadError.value;
  return html`<div class="scroll" ref=${ref}><div class="col">
    ${s.loadError.value && html`<${ErrorCard} error=${s.loadError.value} s=${s} />`}
    ${loading && html`<div class="working"><span class="spin"></span>${L('Открываю сессию…', 'Opening the session…')}</div>`}
    ${t.items.length === 0 && !loading && !s.loadError.value ? html`<${Empty} s=${s} />` : t.items.map((it) => html`<${ItemRow} key=${it.id} it=${it} s=${s} items=${itemsReg} acts=${actsReg} />`)}
    ${!loading && !busy && s.status.value === 'starting' && html`<div class="working"><span class="spin"></span>${L('Запускаю pi…', 'Starting pi…')}</div>`}
    ${busy && html`<div class="working"><span class="spin"></span> ${L('Работаю…', 'Working…')} <kbd>Esc</kbd> ${L('— остановить', 'to stop')}</div>`}
  </div></div>`;
}

/** Inline title editor of a sidebar row: Enter or leaving the field saves, Esc cancels; switching to another app keeps it open. */
function RenameField({ id, title, done }: { id: string; title: string; done: () => void }): VNode {
  const sessions = svc('sessions');
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const name = ref.current?.value.trim() ?? '';
    done();
    if (save && name && name !== title) void sessions?.rename(id, name);
  };
  return html`<input class="sess-rename" ref=${ref} value=${title} maxLength=${200} aria-label=${L('Название сессии', 'Session title')}
    onKeyDown=${(e: KeyboardEvent) => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    }}
    onBlur=${() => { if (document.hasFocus()) finish(true); }} />`;
}

/** Sidebar: new session (opens the empty draft), links, the session tree. */
function Sidebar(): VNode {
  const sessions = svc('sessions');
  const tree = useComputed(() => (sessions ? buildTree(sessions.list.value, sessions.activeId.value, collapsed.value, collapsedGroups.value) : []));
  const [renaming, setRenaming] = useState<string | null>(null);
  if (!sessions) return html`<aside class="side"></aside>`;
  const byId = sessions.byId.value;
  const activeId = sessions.activeId.value;
  const unread = svc('unread');
  const groups = tree.value;
  const now = Date.now();
  const toggle = (sig: typeof collapsed, id: string) => {
    const n = new Set(sig.value);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    sig.value = n;
  };
  const removeSessions = (ids: string[], title: string, text: string) => {
    confirmAsk.value = { title, text, ok: L('Удалить', 'Delete'), run: () => sessions.remove(ids) };
  };
  const sessionMenu = (e: MouseEvent, id: string) => {
    const title = sessions.title(id);
    openMenu(e, title, [
      { label: T('Переименовать', 'Rename'), icon: IC.pencil, run: () => setRenaming(id) },
      { label: T('Удалить', 'Delete'), icon: IC.trash, danger: true, run: () => removeSessions([id], L('Удалить сессию?', 'Delete the session?'),
        L(`«${title}» и её файл будут удалены с диска. Это нельзя отменить.`, `"${title}" and its file will be deleted from disk. This cannot be undone.`)) },
    ]);
  };
  const row = (n: TreeNode) => {
    const x = byId.get(n.id)!;
    const title = sessions.title(n.id);
    const on = n.id === activeId;
    const parent = n.metaParent ? sessions.title(n.metaParent) : null;
    const edit = renaming === n.id;
    const dot = x.status === 'streaming' ? 'running' : x.status === 'starting' ? 'waiting' : unread?.has(n.id) ? 'unread' : '';
    const dotView = html`<span class=${'dot ' + dot} role=${dot === 'unread' ? 'img' : null} aria-label=${dot === 'unread' ? L('Новый ответ', 'New reply') : null}></span>`;
    return html`<div class=${'sess-row' + (edit ? ' editing' : '')} onContextMenu=${edit ? null : (e: MouseEvent) => sessionMenu(e, n.id)}>
      ${n.hasKids
        ? html`<button class="sess-tog" aria-expanded=${n.open} aria-label=${(n.open ? L('Свернуть ветки ', 'Collapse branches of ') : L('Показать ветки ', 'Show branches of ')) + title} onClick=${() => toggle(collapsed, n.id)}><${I} d=${IC.chev} cls=${n.open ? 'rot' : ''} /></button>`
        : html`<span class="sess-tog"></span>`}
      ${edit
        ? html`<div class=${'sess' + (on ? ' on' : '')}>${dotView}<${RenameField} id=${n.id} title=${x.name ?? title} done=${() => setRenaming(null)} /></div>`
        : html`<button class=${'sess' + (on ? ' on' : '')} aria-current=${on ? 'page' : null} title=${title} onClick=${() => sessions.select(n.id)}>
        ${dotView}
        <span class="sess-main"><span class="sess-t">${title}</span>
          ${parent && html`<span class="sess-meta">↳ ${L('от', 'from')} «${parent}»</span>`}</span>
        ${n.hasKids && !n.open
          ? html`<span class="sess-n" title=${L('Скрытых веток: ', 'Hidden branches: ') + n.descendants}>${n.descendants}</span>`
          : html`<span class="sess-w">${x.persisted ? fmtWhen(x.modifiedAt, now, locale.value) : ''}</span>`}
      </button>
      <button class="mini-btn sess-more" aria-label=${L('Действия: ', 'Actions: ') + title} title=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${(e: MouseEvent) => sessionMenu(e, n.id)}><${I} d=${IC.more} /></button>`}
    </div>`;
  };
  const render = (nodes: TreeNode[]): VNode[] => nodes.map((n) => html`<div class="sess-node" key=${n.id}>${row(n)}${n.children.length > 0 ? html`<div class="sess-kids">${render(n.children)}</div>` : null}</div>`);
  const group = (g: TreeGroup) => {
    const name = g.kind === 'chat' ? L('Просто чат', 'Just chat') : baseOf(g.key);
    const project = g.kind === 'chat' ? null : g.key;
    const newHere = () => sessions.newDraft(project);
    const removeAll = () => {
      const ids = sessions.list.value.filter((x) => (g.kind === 'chat' ? x.kind === 'chat' : x.kind === 'project' && x.project === g.key)).map((x) => x.id);
      removeSessions(ids, L(`Удалить сессии «${name}»?`, `Delete the sessions of "${name}"?`), project
        ? L(`Сессий: ${ids.length}. Их файлы будут удалены с диска, папка проекта останется. Это нельзя отменить.`, `Sessions: ${ids.length}. Their files will be deleted from disk; the project folder stays. This cannot be undone.`)
        : L(`Чатов: ${ids.length}. Их файлы будут удалены с диска. Это нельзя отменить.`, `Chats: ${ids.length}. Their files will be deleted from disk. This cannot be undone.`));
    };
    const groupMenu = (e: MouseEvent) => openMenu(e, name, [
      { label: T('Новая сессия', 'New session'), icon: IC.plus, run: newHere },
      { label: T('Удалить все сессии', 'Delete all sessions'), icon: IC.trash, danger: true, run: removeAll },
    ]);
    return html`<div class=${'grp' + (g.open ? '' : ' shut')} key=${g.key}>
      <div class="grp-h" title=${project ?? ''} onContextMenu=${groupMenu}>
        <button class="grp-tog" aria-expanded=${g.open} aria-label=${(g.open ? L('Свернуть ', 'Collapse ') : L('Развернуть ', 'Expand ')) + name} onClick=${() => toggle(collapsedGroups, g.key)}>
          <span class="grp-n">${name}</span><${I} d=${IC.chev} cls=${g.open ? 'rot' : ''} />
        </button>
        <button class="mini-btn grp-b" aria-label=${L('Новая сессия в ', 'New session in ') + name} title=${L('Новая сессия', 'New session')} onClick=${newHere}><${I} d=${IC.plus} /></button>
        <button class="mini-btn grp-b" aria-label=${L('Действия: ', 'Actions: ') + name} title=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${groupMenu}><${I} d=${IC.more} /></button>
      </div>
      ${render(g.nodes)}
    </div>`;
  };
  const links = sorted(reg('ui.sidebar'));
  return html`<aside class="side">
    <${Resizer} side="r" sig=${sideW} lim=${SIDE_W} label=${L('Ширина боковой панели', 'Sidebar width')} />
    <div class="side-acts">
      <button class="side-act" onClick=${() => sessions.newDraft(null)} title=${L('Пустой чат: папку и модель можно выбрать под полем ввода', 'An empty chat: pick the folder and model under the input')}><${I} d=${IC.plus} />${L('Новая сессия', 'New session')}</button>
      ${links.filter(([, l]) => l.place === 'top').map(([k, l]) => html`<button key=${k} class="side-act" onClick=${l.run}><${I} d=${l.icon} />${tx(l.label)}${l.hint && html`<span class="side-hint">${l.hint}</span>`}</button>`)}
    </div>
    <nav class="sess-list" aria-label=${L('Сессии', 'Sessions')}>
      ${groups.map(group)}
      ${groups.length === 0 && html`<div class="side-empty">${L('Сессий пока нет.', 'No sessions yet.')}</div>`}
    </nav>
    <div class="side-foot">${links.filter(([, l]) => l.place !== 'top').map(([k, l]) => html`<button key=${k} class="link" onClick=${l.run}><${I} d=${l.icon} /> ${tx(l.label)}</button>`)}</div>
  </aside>`;
}

/** Title: the session name, or the clickable branch path (middle collapsed beyond 4). */
function Crumbs({ s }: ViewProps): VNode {
  const sessions = svc('sessions');
  const [full, setFull] = useState(false);
  useEffect(() => setFull(false), [s.id]);
  if (!sessions) return html`<div class="tt"></div>`;
  const chain = chainOf(s.id, sessions.byId.value);
  const title = sessions.title(s.id);
  if (chain.length < 2) return html`<h1 class="tt">${title}</h1>`;
  const shown = crumbs(chain, full);
  const hidden = chain.slice(1, -2).map((y) => sessions.title(y.id)).join(' › ');
  return html`<nav class="crumbs" aria-label=${L('Путь ветки', 'Branch path')}>
    ${shown.map((x, i) => html`${i > 0 && html`<span class="crumb-sep" aria-hidden="true">›</span>`}${x === null
      ? html`<button class="crumb" title=${hidden} onClick=${() => setFull(true)}>…</button>`
      : x.id === s.id ? html`<h1 class="tt crumb-cur" aria-current="page" title=${title}>${title}</h1>`
      : html`<button class="crumb" title=${sessions.title(x.id)} onClick=${() => sessions.select(x.id)}>${sessions.title(x.id)}</button>`}`)}
  </nav>`;
}

function TopBar({ s }: ViewProps): VNode {
  const panels = sorted(reg('ui.panels')).filter(([, p]) => p.tab !== false);
  return html`<header class="top">
    <button class="icon-btn menu-btn" aria-label=${L('Сессии', 'Sessions')} onClick=${() => { sidebarOpen.value = true; }}><${I} d=${IC.menu} /></button>
    <div class="top-title"><${Crumbs} s=${s} /></div>
    ${panels.length > 0 && html`<div class="tabs" role="tablist">
      ${panels.map(([id, p]) => {
        const on = panelOpen.value && panel.value === id;
        return html`<button key=${id} role="tab" aria-selected=${on} class=${'tab' + (on ? ' on' : '')} title=${tx(p.label)} onClick=${() => togglePanel(id)}><${I} d=${p.icon} /><span class="tab-label">${tx(p.label)}</span>${!on && p.dot?.() && html`<span class="tab-dot" aria-label=${L('есть новое', 'new activity')}></span>`}</button>`;
      })}
    </div>`}
  </header>`;
}

function Panel({ s }: ViewProps): VNode | null {
  const p = reg('ui.panels')?.get(panel.value);
  if (!p) return null;
  const max = panelMax.value;
  const maxLabel = max ? L('Свернуть в боковую панель (Esc)', 'Collapse to side panel (Esc)') : L('Развернуть на весь экран', 'Expand to full screen');
  return html`<aside class=${'panel' + (max ? ' max' : '')} aria-label=${tx(p.label)}>
    ${!max && html`<${Resizer} side="l" sig=${panelW} lim=${PANEL_W} label=${L('Ширина правой панели', 'Right panel width')} />`}
    <div class="p-head"><b>${tx(p.label)}</b><span class="grow"></span>
      <button class="icon-btn" title=${maxLabel} aria-label=${maxLabel} aria-pressed=${max} onClick=${() => { panelMax.value = !max; }}><${I} d=${max ? IC.collapse : IC.expand} /></button>
      <button class="icon-btn" title=${L('Закрыть панель', 'Close panel')} aria-label=${L('Закрыть панель', 'Close panel')} onClick=${closePanel}><${I} d=${IC.x} /></button></div>
    <div class="p-body"><${p.component} s=${s} /></div>
  </aside>`;
}

/** The whole window. */
export function App(): VNode {
  const sessions = svc('sessions');
  if (!sessions || !reg('ui.items')) return html`<div class="p-empty">${L('Ядро не загрузилось.', 'The kernel failed to load.')}</div>`;
  const s = sessions.active.value;
  const showPanel = panelOpen.value && !!reg('ui.panels')?.get(panel.value);
  return html`<div class=${'shell' + (showPanel ? ' with-panel' : '') + (sidebarOpen.value ? ' side-open' : '')} style=${{ '--side-w': `${sideW.value}px`, '--panel-w': `${panelW.value}px` }}>
    <${Sidebar} />
    <div class="scrim" onClick=${() => { sidebarOpen.value = false; }}></div>
    <main class="main"><${TopBar} s=${s} /><${Transcript} s=${s} /><${Composer} s=${s} /></main>
    ${showPanel && html`<${Panel} s=${s} />`}
    ${sorted(reg('ui.overlays')).map(([k, o]) => html`<${o.component} key=${k} />`)}
  </div>`;
}
