/**
 * Shell layout (owns no feature; reads every registry): sidebar with sessions by project and the
 * branch tree, top bar with the branch path and side-panel tabs, transcript, composer, right
 * panel, overlays.
 */
import { useComputed } from '@preact/signals';
import { html } from 'htm/preact';
import { Component, type VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { baseOf, fmtWhen } from '../logic/format.ts';
import type { Item } from '../logic/transcript.ts';
import { buildTree, chainOf, crumbs, type TreeNode } from '../logic/tree.ts';
import type { ItemProps, MessageAction, SessionView, ViewProps } from '../types.ts';
import { Composer } from './composer.ts';
import { I, IC } from './icons.ts';
import { ErrorCard, FallbackItemView } from './items.ts';
import { closePanel, collapsed, PANEL_W, panel, panelMax, panelOpen, panelW, SIDE_W, sideW, sidebarOpen, togglePanel } from './state.ts';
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

/** Renders one item only when the item object, the session or a registry changes. */
interface RowProps { it: Item; s: SessionView; items: unknown; acts: unknown }
class ItemRow extends Component<RowProps> {
  override shouldComponentUpdate(next: RowProps): boolean {
    const p = this.props;
    return next.it !== p.it || next.s !== p.s || next.items !== p.items || next.acts !== p.acts;
  }
  override render(): VNode {
    const { it, s } = this.props;
    const C = reg('ui.items')?.get(it.kind);
    const body = C ? html`<${C} it=${it} s=${s} />` : html`<${FallbackItemView} it=${it} />`;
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
      : L('Чат без папки: модель отвечает без доступа к файлам и командам.', 'A folderless chat: the model answers without access to files or commands.')}</p>
    ${cards.map(([k, c]) => html`<${c.component} key=${k} s=${s} />`)}
    ${sessions && html`<div class="chips">
      <button class="btn" onClick=${() => void sessions.newSession()}><${I} d=${IC.folder} />${L('Открыть папку…', 'Open a folder…')}</button>
      ${s.project.value && html`<button class="btn" onClick=${() => void sessions.startIn(null)}><${I} d=${IC.chat} />${L('Чат без папки', 'Folderless chat')}</button>`}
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

/** Sidebar: new session (with a menu for recent projects and folderless chats), links, the session tree. */
function Sidebar(): VNode {
  const sessions = svc('sessions');
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setMenu(false); } };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc, true);
    };
  }, [menu]);
  const tree = useComputed(() => (sessions ? buildTree(sessions.list.value, sessions.activeId.value, collapsed.value) : []));
  if (!sessions) return html`<aside class="side"></aside>`;
  const byId = sessions.byId.value;
  const activeId = sessions.activeId.value;
  const groups = tree.value;
  const now = Date.now();
  const toggle = (id: string) => {
    const n = new Set(collapsed.value);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    collapsed.value = n;
  };
  const row = (n: TreeNode) => {
    const x = byId.get(n.id)!;
    const title = sessions.title(n.id);
    const on = n.id === activeId;
    const parent = n.metaParent ? sessions.title(n.metaParent) : null;
    return html`<div class="sess-row">
      ${n.hasKids
        ? html`<button class="sess-tog" aria-expanded=${n.open} aria-label=${(n.open ? L('Свернуть ветки ', 'Collapse branches of ') : L('Показать ветки ', 'Show branches of ')) + title} onClick=${() => toggle(n.id)}><${I} d=${IC.chev} cls=${n.open ? 'rot' : ''} /></button>`
        : html`<span class="sess-tog"></span>`}
      <button class=${'sess' + (on ? ' on' : '')} aria-current=${on ? 'page' : null} title=${title} onClick=${() => sessions.select(n.id)}>
        <span class=${'dot ' + (x.status === 'streaming' ? 'running' : x.status === 'starting' ? 'waiting' : '')}></span>
        <span class="sess-main"><span class="sess-t">${title}</span>
          ${parent && html`<span class="sess-meta">↳ ${L('от', 'from')} «${parent}»</span>`}</span>
        ${n.hasKids && !n.open
          ? html`<span class="sess-n" title=${L('Скрытых веток: ', 'Hidden branches: ') + n.descendants}>${n.descendants}</span>`
          : html`<span class="sess-w">${x.persisted ? fmtWhen(x.modifiedAt, now, locale.value) : ''}</span>`}
      </button>
    </div>`;
  };
  const render = (nodes: TreeNode[]): VNode[] => nodes.map((n) => html`<div class="sess-node" key=${n.id}>${row(n)}${n.children.length > 0 ? html`<div class="sess-kids">${render(n.children)}</div>` : null}</div>`);
  const links = sorted(reg('ui.sidebar'));
  const recent = sessions.projects.value.filter((p) => p.exists).slice(0, 5);
  return html`<aside class="side">
    <${Resizer} side="r" sig=${sideW} lim=${SIDE_W} label=${L('Ширина боковой панели', 'Sidebar width')} />
    <div class="side-acts">
      <div class="side-split" ref=${menuRef}>
        <button class="side-act" onClick=${() => void sessions.newSession()} title=${L('Выбрать папку проекта и начать сессию', 'Pick a project folder and start a session')}><${I} d=${IC.plus} />${L('Новая сессия', 'New session')}</button>
        <button class="side-more" aria-label=${L('Другие способы начать', 'More ways to start')} aria-expanded=${menu} onClick=${() => setMenu(!menu)}><${I} d=${IC.chevDown} /></button>
        ${menu && html`<div class="menu" role="menu">
          ${recent.length > 0 && html`<div class="pop-h">${L('Недавние проекты', 'Recent projects')}</div>`}
          ${recent.map((p) => html`<button role="menuitem" class="pop-i" title=${p.path} onClick=${() => { setMenu(false); void sessions.startIn(p.path); }}><${I} d=${IC.folder} /><span class="pop-l">${p.name}</span></button>`)}
          <button role="menuitem" class="pop-i" onClick=${() => { setMenu(false); void sessions.newSession(); }}><${I} d=${IC.folder} /><span class="pop-l">${L('Другая папка…', 'Another folder…')}</span></button>
          <button role="menuitem" class="pop-i" onClick=${() => { setMenu(false); void sessions.startIn(null); }}><${I} d=${IC.chat} /><span class="pop-l">${L('Новый чат без папки', 'New folderless chat')}</span></button>
        </div>`}
      </div>
      ${links.filter(([, l]) => l.place === 'top').map(([k, l]) => html`<button key=${k} class="side-act" onClick=${l.run}><${I} d=${l.icon} />${tx(l.label)}${l.hint && html`<span class="side-hint">${l.hint}</span>`}</button>`)}
    </div>
    <nav class="sess-list" aria-label=${L('Сессии', 'Sessions')}>
      ${groups.map((g) => html`<div class="grp" key=${g.key}><div class="grp-h" title=${g.kind === 'chat' ? '' : g.key}>${g.kind === 'chat' ? L('Без папки', 'No folder') : baseOf(g.key)}</div>${render(g.nodes)}</div>`)}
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
        return html`<button key=${id} role="tab" aria-selected=${on} class=${'tab' + (on ? ' on' : '')} title=${tx(p.label)} onClick=${() => togglePanel(id)}><${I} d=${p.icon} /><span class="tab-label">${tx(p.label)}</span></button>`;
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
