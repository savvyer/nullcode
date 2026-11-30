/**
 * The Browser panel: tabs of the session's built-in browser, the address bar, the device menu and
 * element picking (a picked element goes straight into the composer).
 *
 * Nothing above the page ever changes height: the page is a native view sized to `.br-page`, and a
 * row that came and went would resize it under the pointer (it flickered and the next click hit
 * another element). A page dialog and the custom size form take the address bar's place, at its
 * height; the agent's mocks are a button in it.
 *
 * The page itself is a native view the main process places over `.br-page`; this component
 * reports that area (`browser.setView`) and hides the view while a menu or dialog of the app
 * covers it, since HTML cannot be drawn over a native view.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { COLOR_SCHEMES, CPU_RATES, DEVICES, emulatedViewport, fitDevice, NETWORKS, MAX_VIEWPORT, MIN_VIEWPORT, type BrowserState, type BrowserTabState, type DeviceDef, type Emulation, type Rect } from '../../shared/browser.ts';
import type { Result } from '../../shared/errors.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, T, tx } from '../i18n.ts';
import { isLive, type LiveView, type ViewProps } from '../types.ts';
import { confirmAsk } from './modals.ts';
import { I, IC } from './icons.ts';
import { openMenu, type MenuItem } from './menu.ts';
import { MOD, toast } from './state.ts';
import { Field, Toggle } from './widgets.ts';

/** App popups that may cover the page area. */
const COVERS = '.menu, .modal, .pop, .mp-list, [role="dialog"]';

/** Applies a call's new state, or shows its failure. */
function apply(view: LiveView, r: Result<BrowserState>): boolean {
  if (r.ok) {
    const st = svc('browser')?.of(view);
    if (st) st.value = r.value;
  } else toast(r.error);
  return r.ok;
}

const tabTitle = (t: BrowserTabState): string => t.title || (t.url === 'about:blank' || !t.url ? L('Новая вкладка', 'New tab') : t.url.replace(/^https?:\/\//, ''));
const deviceLabel = (e: Emulation): string => {
  if (e.device === 'responsive') return L('Адаптивный', 'Responsive');
  const def = DEVICES.find((d) => d.id === e.device);
  if (def) return def.name;
  const vp = emulatedViewport(e);
  return vp ? `${vp.width} × ${vp.height}` : e.device;
};
const SCHEME_LABEL: Record<Emulation['colorScheme'], ReturnType<typeof T>> = { system: T('Как в системе', 'System'), light: T('Светлая', 'Light'), dark: T('Тёмная', 'Dark') };
const NETWORK_LABEL: Record<Emulation['network'], ReturnType<typeof T>> = { online: T('Без ограничений', 'No throttling'), fast4g: T('Быстрый 4G', 'Fast 4G'), slow3g: T('Медленный 3G', 'Slow 3G'), offline: T('Офлайн', 'Offline') };
const GROUP = { phone: T('Телефоны', 'Phones'), tablet: T('Планшеты', 'Tablets'), laptop: T('Ноутбук и монитор', 'Laptop and desktop') } as const;

/** The page area in window coordinates, and whether an app popup covers it. */
function usePageArea(el: { current: HTMLElement | null }): { rect: Rect | null; covered: boolean } {
  const [rect, setRect] = useState<Rect | null>(null);
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const measure = () => {
      const r = node.getBoundingClientRect();
      const next = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
      setRect((prev) => (prev && prev.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height ? prev : next));
      const hit = [...document.querySelectorAll<HTMLElement>(COVERS)].some((p) => {
        const b = p.getBoundingClientRect();
        return b.width > 0 && b.height > 0 && b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top;
      });
      setCovered(hit);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    // Popups mount anywhere in the document; the panel moves when the sidebar or a strip changes.
    // One measurement per frame however many mutations come.
    let pending = false;
    const mo = new MutationObserver(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => { pending = false; measure(); });
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
    addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      mo.disconnect();
      removeEventListener('resize', measure);
    };
  }, [el.current]);
  return { rect, covered };
}

/** The device and emulation menu. */
function deviceMenu(e: MouseEvent, view: LiveView, tab: BrowserTabState, em: Emulation, onCustom: () => void): void {
  const set = (patch: Partial<Emulation>) => void call('browser.emulate', { sessionId: view.id, tabId: tab.id, emulation: { ...em, ...patch } }).then((r) => apply(view, r));
  const device = (d: DeviceDef): MenuItem => ({ section: GROUP[d.group], label: d.name, icon: d.group === 'laptop' ? IC.monitor : IC.phone, hint: d.group === 'laptop' ? '' : `${d.width}×${d.height}`, checked: em.device === d.id, run: () => set({ device: d.id }) });
  const items: MenuItem[] = [
    { label: T('Адаптивный', 'Responsive'), icon: IC.expand, hint: L('по панели', 'fills the panel'), checked: em.device === 'responsive', run: () => set({ device: 'responsive', landscape: false }) },
    ...DEVICES.map(device),
    { section: T('Размер', 'Size'), label: T('Свой размер…', 'Custom size…'), icon: IC.pencil, checked: em.device === 'custom', run: onCustom },
    ...(em.device !== 'responsive' ? [{ section: T('Размер', 'Size'), label: em.landscape ? T('Портретная ориентация', 'Portrait') : T('Альбомная ориентация', 'Landscape'), icon: IC.rotate, run: () => set({ landscape: !em.landscape }) }] : []),
    ...COLOR_SCHEMES.map((c): MenuItem => ({ section: T('Тема страницы', 'Page theme'), label: SCHEME_LABEL[c], icon: IC.gear, checked: em.colorScheme === c, run: () => set({ colorScheme: c }) })),
    ...NETWORKS.map((n): MenuItem => ({ section: T('Сеть', 'Network'), label: NETWORK_LABEL[n], icon: IC.globe, checked: em.network === n, run: () => set({ network: n }) })),
    ...CPU_RATES.map((c): MenuItem => ({ section: T('Процессор', 'CPU'), label: c === 1 ? T('Без замедления', 'No throttling') : L(`Медленнее в ${c} раза`, `${c}× slowdown`), icon: IC.gear, checked: em.cpu === c, run: () => set({ cpu: c }) })),
  ];
  openMenu(e, L('Устройство', 'Device'), items);
}

/** Asks, then deletes cookies, cache and storage of every tab (the panel's "…" menu and Settings → Browser). */
export function askClearBrowserData(): void {
  confirmAsk.value = {
    title: L('Очистить данные браузера?', 'Clear browser data?'),
    text: L('Удалятся cookies, кэш и хранилище всех вкладок во всех сессиях; открытые страницы перезагрузятся.', 'Cookies, cache and storage of every tab in every session are deleted; open pages reload.'),
    ok: L('Очистить', 'Clear'),
    run: async () => {
      const r = await call('browser.clearData');
      toast(r.ok ? L('Данные браузера удалены', 'Browser data cleared') : r.error);
    },
  };
}

/** Settings → Browser: the agent's browser tools (Agent setting `browserTools`) and clearing the profile. */
export function BrowserSettings(): VNode {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { void call('agentSettings.get').then((r) => (r.ok ? setOn(r.value.values.browserTools) : toast(r.error))); }, []);
  const set = async (v: boolean) => {
    const r = await call('agentSettings.set', { browserTools: v });
    if (r.ok) setOn(r.value.values.browserTools);
    else toast(r.error);
  };
  return html`
    <section class="set-sec">
      <${Field} id="browser" label=${L('Инструменты агента', 'Agent tools')} hint=${L('Инструменты browser_* в проектах: агент открывает страницы во вкладке «Браузер», кликает, заполняет формы, читает консоль и сеть. Страницы грузятся с вашего компьютера; профиль отдельный и живёт в памяти до выхода.', 'The browser_* tools in projects: the agent opens pages in the Browser tab, clicks, fills forms, reads the console and network. Pages load from your computer; the profile is separate and lives in memory until you quit.')}><${Toggle} id="browser" label=${L('Инструменты агента', 'Agent tools')} on=${!!on} disabled=${on === null} onChange=${(v: boolean) => void set(v)} /><//>
      <${Field} id="browser-clear" label=${L('Данные браузера', 'Browser data')} hint=${L('Cookies, кэш и хранилище всех вкладок во всех сессиях; открытые страницы перезагрузятся.', 'Cookies, cache and storage of every tab in every session; open pages reload.')}><button id="browser-clear" class="btn sm" onClick=${askClearBrowserData}>${L('Очистить', 'Clear')}</button><//>
    </section>`;
}

/** The custom viewport size form, in the address bar's place. */
function CustomSize({ view, tab, em, close }: { view: LiveView; tab: BrowserTabState; em: Emulation; close: () => void }): VNode {
  const [w, setW] = useState(String(em.width));
  const [h, setH] = useState(String(em.height));
  const submit = async (ev: Event) => {
    ev.preventDefault();
    const width = Math.round(Number(w)), height = Math.round(Number(h));
    const fits = (n: number) => n >= MIN_VIEWPORT && n <= MAX_VIEWPORT;
    if (!fits(width) || !fits(height)) return toast(L(`Ширина и высота — от ${MIN_VIEWPORT} до ${MAX_VIEWPORT}`, `Width and height must be ${MIN_VIEWPORT} to ${MAX_VIEWPORT}`));
    if (apply(view, await call('browser.emulate', { sessionId: view.id, tabId: tab.id, emulation: { ...em, device: 'custom', width, height, landscape: false } }))) close();
  };
  return html`<form class="br-bar br-alt" onSubmit=${submit}>
    <span>${L('Свой размер', 'Custom size')}</span>
    <input class="br-num" type="number" min=${MIN_VIEWPORT} max=${MAX_VIEWPORT} value=${w} aria-label=${L('Ширина', 'Width')} onInput=${(e: Event) => setW((e.target as HTMLInputElement).value)} />×
    <input class="br-num" type="number" min=${MIN_VIEWPORT} max=${MAX_VIEWPORT} value=${h} aria-label=${L('Высота', 'Height')} onInput=${(e: Event) => setH((e.target as HTMLInputElement).value)} />
    <span class="grow"></span><button class="btn sm primary" type="submit">${L('Применить', 'Apply')}</button><button class="btn sm" type="button" onClick=${close}>${L('Отмена', 'Cancel')}</button>
  </form>`;
}

/** The page's alert, confirm or prompt, in the address bar's place. */
function DialogBar({ view, tab, st }: { view: LiveView; tab: BrowserTabState; st: BrowserState }): VNode | null {
  const d = st.dialog;
  const [text, setText] = useState(d?.defaultPrompt ?? '');
  if (!d) return null;
  const asks = d.origin ? L(`${d.origin} спрашивает: `, `${d.origin} says: `) : L('Страница спрашивает: ', 'The page says: ');
  const answer = (accept: boolean) => void call('browser.dialog', { sessionId: view.id, tabId: tab.id, accept, ...(d.type === 'prompt' && accept ? { text } : {}) }).then((r) => apply(view, r));
  return html`<div class="br-bar br-alt br-dialog" role="alertdialog" aria-label=${L('Диалог страницы', 'Page dialog')}>
    <${I} d=${IC.warn} /><span class="br-msg" title=${asks + d.message}>${asks}<b>${d.message}</b></span>
    ${d.type === 'prompt' && html`<input class="br-input" value=${text} aria-label=${L('Ответ', 'Answer')} onInput=${(e: Event) => setText((e.target as HTMLInputElement).value)} />`}
    <button class="btn sm primary" onClick=${() => answer(true)}>${L('ОК', 'OK')}</button>
    ${d.type !== 'alert' && html`<button class="btn sm" onClick=${() => answer(false)}>${L('Отмена', 'Cancel')}</button>`}
  </div>`;
}

/** The agent's request mocks of the shown tab: a button in the address bar, a menu to remove them. */
function MocksButton({ view, tab, st }: { view: LiveView; tab: BrowserTabState; st: BrowserState }): VNode | null {
  if (!st.mocks.length) return null;
  const remove = (pattern?: string) => void call('browser.removeMocks', { sessionId: view.id, tabId: tab.id, ...(pattern ? { pattern } : {}) }).then((r) => apply(view, r));
  const list = (e: MouseEvent) => openMenu(e, L('Подмены запросов', 'Request mocks'), [
    ...st.mocks.map((m): MenuItem => ({
      section: T('Снять подмену', 'Remove a mock'),
      label: `${m.pattern} → ${m.abort ? L('ошибка сети', 'network error') : m.status ? String(m.status) : L('задержка', 'delay')}${m.delayMs ? `, ${m.delayMs} ms` : ''}`,
      icon: IC.x,
      run: () => remove(m.pattern),
    })),
    { label: T('Снять все', 'Remove all'), icon: IC.trash, danger: true, run: () => remove() },
  ]);
  const label = L(`Агент подменяет запросы: ${st.mocks.length}`, `The agent mocks ${st.mocks.length} request pattern${st.mocks.length > 1 ? 's' : ''}`);
  return html`<button class="icon-btn br-mocks" title=${label} aria-label=${label} onClick=${list}><${I} d=${IC.swap} /><span>${st.mocks.length}</span></button>`;
}

export function BrowserPanel({ s }: ViewProps): VNode {
  if (!isLive(s)) return html`<div class="p-empty">${L('Браузер появится, когда начнётся сессия: отправьте первое сообщение.', 'The browser opens once the session has started: send the first message.')}</div>`;
  return html`<${LivePanel} key=${s.id} view=${s} />`;
}

function LivePanel({ view }: { view: LiveView }): VNode {
  const service = svc('browser');
  const st = service?.of(view).value;
  const area = useRef<HTMLDivElement>(null);
  const { rect, covered } = usePageArea(area);
  const [address, setAddress] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  const tab = st?.tabs.find((t) => t.id === st.activeTabId) ?? null;

  // The native view follows the page area; it is hidden while covered and when the panel goes away.
  useEffect(() => {
    void call('browser.setView', { sessionId: rect && !covered ? view.id : null, area: rect && !covered ? rect : null });
  }, [rect?.x, rect?.y, rect?.width, rect?.height, covered, view.id]);
  useEffect(() => () => void call('browser.setView', { sessionId: null, area: null }), []);
  useEffect(() => setAddress(null), [tab?.id, tab?.url]);

  if (!st) return html`<div class="p-empty">…</div>`;
  const em = st.emulation;
  const go = async (target: string) => {
    if (!target.trim()) return;
    if (tab) apply(view, await call('browser.navigate', { sessionId: view.id, tabId: tab.id, target }));
    else apply(view, await call('browser.openTab', { sessionId: view.id, url: target }));
    setAddress(null);
  };
  const nav = (target: 'back' | 'forward' | 'reload' | 'stop') => tab && void call('browser.navigate', { sessionId: view.id, tabId: tab.id, target }).then((r) => apply(view, r));
  const newTab = () => void call('browser.openTab', { sessionId: view.id }).then((r) => { if (apply(view, r)) requestAnimationFrame(() => document.getElementById('br-address')?.focus()); });
  const pick = () => void call('browser.pick', { sessionId: view.id, on: !st.picking }).then((r) => apply(view, r));
  const more = (e: MouseEvent) => tab && openMenu(e, L('Ещё', 'More'), [
    { label: T('Открыть в системном браузере', 'Open in the system browser'), icon: IC.external, run: () => void call('browser.openExternal', { sessionId: view.id, tabId: tab.id }).then((r) => { if (!r.ok) toast(r.error); }) },
    { label: T('Инструменты разработчика', 'Developer tools'), icon: IC.term, run: () => void call('browser.devtools', { sessionId: view.id, tabId: tab.id }) },
    { label: T('Очистить данные браузера…', 'Clear browser data…'), icon: IC.trash, danger: true, run: askClearBrowserData },
  ]);
  const vp = emulatedViewport(em);
  const frame = vp && rect ? fitDevice(rect, vp) : null;

  const agentLabel = st.agentBusy ? L('Агент управляет страницей', 'The agent is driving the page') : L('Вкладка агента', 'The agent\'s tab');

  return html`<div class="br">
    <div class="br-tabs" role="tablist" aria-label=${L('Вкладки браузера', 'Browser tabs')}>
      ${st.tabs.map((t) => html`<div key=${t.id} role="tab" aria-selected=${t.id === st.activeTabId} class=${'br-tab' + (t.id === st.activeTabId ? ' on' : '') + (t.loading ? ' loading' : '')} title=${`${tabTitle(t)}\n${t.url}`}>
        <button class="br-tab-b" onClick=${() => void call('browser.selectTab', { sessionId: view.id, tabId: t.id }).then((r) => apply(view, r))}>
          ${t.id === st.agentTabId && html`<span class=${'br-agent' + (st.agentBusy ? ' busy' : '')} title=${agentLabel} aria-label=${agentLabel}></span>`}
          <span class="br-tab-t">${tabTitle(t)}</span>
        </button>
        <button class="br-tab-x" aria-label=${L('Закрыть вкладку', 'Close tab')} title=${L('Закрыть вкладку', 'Close tab')} onClick=${() => void call('browser.closeTab', { sessionId: view.id, tabId: t.id }).then((r) => apply(view, r))}><${I} d=${IC.x} /></button>
      </div>`)}
      <button class="icon-btn br-new" title=${L('Новая вкладка', 'New tab')} aria-label=${L('Новая вкладка', 'New tab')} onClick=${newTab}><${I} d=${IC.plus} /></button>
    </div>
    ${st.dialog && tab ? html`<${DialogBar} key=${`${tab.id}:${st.dialog?.message ?? ''}`} view=${view} tab=${tab} st=${st} />`
    : custom && tab ? html`<${CustomSize} view=${view} tab=${tab} em=${em} close=${() => setCustom(false)} />`
    : html`<div class="br-bar">
      <button class="icon-btn" disabled=${!tab?.canGoBack} title=${L('Назад', 'Back')} aria-label=${L('Назад', 'Back')} onClick=${() => nav('back')}><${I} d=${IC.back} /></button>
      <button class="icon-btn" disabled=${!tab?.canGoForward} title=${L('Вперёд', 'Forward')} aria-label=${L('Вперёд', 'Forward')} onClick=${() => nav('forward')}><${I} d=${IC.forward} /></button>
      ${tab?.loading
        ? html`<button class="icon-btn" title=${L('Остановить', 'Stop')} aria-label=${L('Остановить', 'Stop')} onClick=${() => nav('stop')}><${I} d=${IC.x} /></button>`
        : html`<button class="icon-btn" disabled=${!tab} title=${L('Обновить', 'Reload')} aria-label=${L('Обновить', 'Reload')} onClick=${() => nav('reload')}><${I} d=${IC.refresh} /></button>`}
      <form class="br-addr" onSubmit=${(e: Event) => { e.preventDefault(); void go(address ?? tab?.url ?? ''); }}>
        <input id="br-address" value=${address ?? (tab && tab.url !== 'about:blank' ? tab.url : '')} placeholder=${L('Адрес, например localhost:5173', 'Address, like localhost:5173')} aria-label=${L('Адрес страницы', 'Page address')} spellcheck=${false}
          onInput=${(e: Event) => setAddress((e.target as HTMLInputElement).value)} onFocus=${(e: Event) => (e.target as HTMLInputElement).select()} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Escape') { setAddress(null); (e.target as HTMLInputElement).blur(); } }} />
      </form>
      ${tab && html`<${MocksButton} view=${view} tab=${tab} st=${st} />`}
      <button class=${'br-device' + (em.device !== 'responsive' ? ' set' : '')} disabled=${!tab} title=${L('Устройство, тема, сеть', 'Device, theme, network')} onClick=${(e: MouseEvent) => tab && deviceMenu(e, view, tab, em, () => setCustom(true))}>
        <${I} d=${em.device === 'responsive' || DEVICES.find((d) => d.id === em.device)?.group === 'laptop' ? IC.monitor : IC.phone} /><span>${deviceLabel(em)}</span><${I} d=${IC.chevDown} />
      </button>
      <button class=${'icon-btn' + (st.picking ? ' on' : '')} disabled=${!tab} aria-pressed=${st.picking} title=${st.picking ? L('Кликните по элементу страницы — он попадёт в сообщение; Esc — выйти', 'Click an element of the page to add it to the message; Esc to stop') : L(`Выбрать элемент для сообщения (${MOD}⇧S)`, `Pick an element for the message (${MOD}⇧S)`)} aria-label=${L('Выбрать элемент', 'Pick an element')} onClick=${pick}><${I} d=${IC.pointer} /></button>
      <button class="icon-btn" disabled=${!tab} title=${L('Ещё', 'More')} aria-label=${L('Ещё', 'More')} onClick=${more}><${I} d=${IC.more} /></button>
    </div>`}
    <div class=${'br-page' + (vp ? ' device' : '')} ref=${area}>
      ${!tab && html`<div class="br-empty">
        <${I} d=${IC.globe} />
        <p>${L('Откройте адрес выше или попросите агента проверить страницу.', 'Open an address above or ask the agent to check a page.')}</p>
        <p class="muted">${L('Отдельный профиль без ваших cookies: всё хранится в памяти до выхода из nullcode.', 'A separate profile without your cookies: everything stays in memory until nullcode quits.')}</p>
      </div>`}
      ${tab && covered && html`<div class="br-empty muted">${L('Страница скрыта, пока открыто меню', 'The page is hidden while a menu is open')}</div>`}
      ${tab && frame && rect && html`<div class="br-frame" style=${{ left: `${frame.x - rect.x - 1}px`, top: `${frame.y - rect.y - 1}px`, width: `${frame.width + 2}px`, height: `${frame.height + 2}px` }}></div>
        <div class="br-size" style=${{ top: `${frame.y - rect.y + frame.height + 6}px` }}>${vp!.width} × ${vp!.height}${frame.scale < 1 ? ` · ${Math.round(frame.scale * 100)}%` : ''}</div>`}
    </div>
  </div>`;
}
