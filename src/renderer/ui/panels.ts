/** The right sidebar: one strip of tabs over the `ui.panels` registry, and the list of tools while no tab is open. */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { reg, sorted, viewState } from '../ctx.ts';
import { L, tx } from '../i18n.ts';
import { inOpeningOrder } from '../logic/tab-order.ts';
import type { PanelDef, PanelTab, SessionView, ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { openMenu, type MenuItem } from './menu.ts';
import { closePanel, openPanel, PANEL_W, panel, panelMax, panelOpen, panelW } from './state.ts';
import { Resizer } from './widgets.ts';

interface OpenTab { key: string; id: string; p: PanelDef; t: PanelTab }

/** Keys of the session's tabs in the order they were opened. */
const order = viewState(() => ({ keys: [] as string[] }));

/** Every open tab of the session, in strip order. The order is noted on each read: the top bar or the sidebar reads the tabs whenever they change. */
function openTabs(s: SessionView): OpenTab[] {
  const open = sorted(reg('ui.panels')).flatMap(([id, p]) => p.tabs(s).map((t) => ({ key: `${id}:${t.id}`, id, p, t })));
  const tabs = inOpeningOrder(order(s).keys, open);
  order(s).keys = tabs.map((t) => t.key);
  return tabs;
}

/** The panel whose tab is shown: the last chosen one, or the first with a tab in this session (another session may not have the chosen one). */
export function shownPanel(s: SessionView): string | null {
  const tabs = openTabs(s);
  return (tabs.find((t) => t.id === panel.value) ?? tabs[0])?.id ?? null;
}

function choices(s: SessionView): MenuItem[] {
  return sorted(reg('ui.panels')).flatMap(([, p]) => {
    const { open } = p;
    if (!open) return [];
    const ready = !p.ready || p.ready(s);
    return [{ label: p.label, icon: p.icon, disabled: !ready, hint: ready ? '' : L('после первого сообщения', 'after the first message'), run: () => open(s) }];
  });
}

/** The same button in the top bar (closed) and in the sidebar's head (open): the focus follows it. */
export function PanelToggle({ s }: ViewProps): VNode {
  const on = panelOpen.value;
  const label = on ? L('Закрыть панель', 'Close panel') : L('Открыть панель', 'Open panel');
  const fresh = openTabs(s).some(({ t }) => t.dot) && !on;
  const toggle = () => {
    if (on) closePanel();
    else openPanel();
    requestAnimationFrame(() => document.getElementById('panel-toggle')?.focus());
  };
  return html`<button id="panel-toggle" class="icon-btn panel-toggle" title=${label} aria-label=${label} aria-expanded=${on} onClick=${toggle}><${I} d=${IC.panel} />${fresh && html`<${NewDot} />`}</button>`;
}

const NewDot = (): VNode => html`<span class="tab-dot" role="img" aria-label=${L('есть новое', 'new activity')}></span>`;

function Tab({ id, p, t, s, on }: { id: string; p: PanelDef; t: PanelTab; s: SessionView; on: boolean }): VNode {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (on) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [on]);
  const title = tx(t.title);
  const close = L('Закрыть вкладку', 'Close tab');
  return html`<div class=${'ptab' + (on ? ' on' : '') + (t.loading ? ' loading' : '')} role="presentation" title=${t.tip ?? title} ref=${ref}>
    <button class="ptab-b" role="tab" aria-selected=${on} onClick=${() => { p.select?.(s, t.id); openPanel(id); }}>
      <${I} d=${p.icon} />
      ${t.agent && html`<span class=${'ptab-agent' + (t.agent.busy ? ' busy' : '')} role="img" title=${t.agent.label} aria-label=${t.agent.label}></span>`}
      <span class="ptab-t">${title}</span>
      ${t.dot && html`<${NewDot} />`}
    </button>
    <button class="ptab-x" title=${close} aria-label=${`${close}: ${title}`} onClick=${() => p.close(s, t.id)}><${I} d=${IC.x} /></button>
  </div>`;
}

export function Panel({ s }: ViewProps): VNode {
  const shown = shownPanel(s);
  const def = shown === null ? undefined : reg('ui.panels').get(shown);
  const max = panelMax.value;
  const maxLabel = max ? L('Свернуть в боковую панель (Esc)', 'Collapse to side panel (Esc)') : L('Развернуть на весь экран', 'Expand to full screen');
  const add = L('Открыть вкладку', 'Open a tab');
  return html`<aside class=${'panel' + (max ? ' max' : '')} aria-label=${L('Правая панель', 'Right panel')}>
    ${!max && html`<${Resizer} side="l" sig=${panelW} lim=${PANEL_W} label=${L('Ширина правой панели', 'Right panel width')} />`}
    <div class="p-head">
      ${def && html`<div class="ptabs" role="tablist" aria-label=${L('Вкладки панели', 'Panel tabs')}>
        ${openTabs(s).map(({ key, id, p, t }) => html`<${Tab} key=${key} id=${id} p=${p} t=${t} s=${s} on=${id === shown && t.current !== false} />`)}
      </div>`}
      <button class="icon-btn ptab-add" title=${add} aria-label=${add} aria-haspopup="menu" onClick=${(e: MouseEvent) => openMenu(e, add, choices(s))}><${I} d=${IC.plus} /></button>
      <span class="grow"></span>
      <button class="icon-btn" title=${maxLabel} aria-label=${maxLabel} aria-pressed=${max} onClick=${() => { panelMax.value = !max; }}><${I} d=${max ? IC.collapse : IC.expand} /></button>
      <${PanelToggle} s=${s} />
    </div>
    ${def
      ? html`<div class="p-body" key=${shown}><${def.component} s=${s} /></div>`
      : html`<div class="p-list">${choices(s).map((c) => html`<button key=${c.icon} disabled=${c.disabled} onClick=${c.run}><${I} d=${c.icon} /><span>${tx(c.label)}</span>${c.hint && html`<span class="menu-hint">${c.hint}</span>`}</button>`)}</div>`}
  </aside>`;
}
