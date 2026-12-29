/**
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
import { COLOR_SCHEMES, CPU_RATES, DEVICES, emulatedViewport, fitDevice, NETWORKS, normalizeAddress, PAGE_GONE, MAX_VIEWPORT, MIN_VIEWPORT, type BrowserState, type BrowserTabState, type DeviceDef, type Emulation, type Rect } from '../../shared/browser.ts';
import type { Result } from '../../shared/errors.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, ruCount, T } from '../i18n.ts';
import { isLive, type LiveView, type SessionView, type ViewProps } from '../types.ts';
import { Button, Field, I, IC, IconButton, type MenuItem, openMenu, PickButton, Popover, Toggle, useEscape } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { showPanel } from './panels.ts';
import { comboLabel, toast } from './state.ts';

/** App popups that may cover the page area. */
const COVERS = '.popover, .pop, .modal';

function apply(view: LiveView, r: Result<BrowserState>): boolean {
  if (r.ok) {
    svc('browser').of(view).value = r.value;
  } else toast(r.error);
  return r.ok;
}

export const tabTitle = (t: BrowserTabState): string => t.title || (t.url === 'about:blank' || !t.url ? L('Новая вкладка', 'New tab') : t.url.replace(/^https?:\/\//, ''));
export const agentLabel = (st: BrowserState): string => (st.agentBusy ? L('Агент управляет страницей', 'The agent is driving the page') : L('Вкладка агента', 'The agent\'s tab'));

export function openPage(s: SessionView): void {
  if (!isLive(s)) return;
  void call('browser.openTab', { sessionId: s.id }).then((r) => {
    if (!apply(s, r)) return;
    showPanel(s, 'browser');
    requestAnimationFrame(() => document.getElementById('br-address')?.focus());
  });
}

export function selectPage(s: SessionView, tabId: string): void {
  if (isLive(s)) void call('browser.selectTab', { sessionId: s.id, tabId }).then((r) => apply(s, r));
}

export function closePage(s: SessionView, tabId: string): void {
  if (isLive(s)) void call('browser.closeTab', { sessionId: s.id, tabId }).then((r) => apply(s, r));
}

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

/** The bar and the size form take each other's place, and the focused control goes away with it. */
const focusBar = (control: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`.br-bar ${control}`)?.focus());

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
    ...CPU_RATES.map((c): MenuItem => ({ section: T('Процессор', 'CPU'), label: c === 1 ? T('Без замедления', 'No throttling') : L(`Медленнее в ${ruCount(c, 'раз', 'раза', 'раз')}`, `${c}× slowdown`), icon: IC.gear, checked: em.cpu === c, run: () => set({ cpu: c }) })),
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
      <${Field} id="browser" label=${L('Инструменты агента', 'Agent tools')} hint=${L('Инструмент browser: агент открывает страницы во вкладках правой панели, кликает, заполняет формы, читает консоль и сеть. Страницы грузятся с вашего компьютера; профиль отдельный и живёт в памяти до выхода.', 'The browser tool: the agent opens pages in tabs of the right panel, clicks, fills forms, reads the console and network. Pages load from your computer; the profile is separate and lives in memory until you quit.')}><${Toggle} id="browser" label=${L('Инструменты агента', 'Agent tools')} on=${!!on} disabled=${on === null} onChange=${(v: boolean) => void set(v)} /><//>
      <${Field} id="browser-clear" label=${L('Данные браузера', 'Browser data')} hint=${L('Cookies, кэш и хранилище всех вкладок во всех сессиях; открытые страницы перезагрузятся.', 'Cookies, cache and storage of every tab in every session; open pages reload.')}><${Button} id="browser-clear" small onClick=${askClearBrowserData}>${L('Очистить', 'Clear')}<//><//>
    </section>`;
}

function CustomSize({ view, tab, em, close }: { view: LiveView; tab: BrowserTabState; em: Emulation; close: () => void }): VNode {
  const [w, setW] = useState(String(em.width));
  const [h, setH] = useState(String(em.height));
  useEscape(close);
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
    <span class="grow"></span><${Button} small kind="primary" type="submit">${L('Применить', 'Apply')}<//><${Button} small type="button" onClick=${close}>${L('Отмена', 'Cancel')}<//>
  </form>`;
}

function DialogBar({ view, tab, st }: { view: LiveView; tab: BrowserTabState; st: BrowserState }): VNode | null {
  const d = st.dialog;
  const [text, setText] = useState(d?.defaultPrompt ?? '');
  /** The message's button while the whole text is open. */
  const [full, setFull] = useState<HTMLElement | null>(null);
  if (!d) return null;
  const asks = d.origin ? L(`${d.origin} спрашивает: `, `${d.origin} says: `) : L('Страница спрашивает: ', 'The page says: ');
  const message = () => html`${asks}<b>${d.message}</b>`;
  const answer = (accept: boolean) => void call('browser.dialog', { sessionId: view.id, tabId: tab.id, accept, ...(d.type === 'prompt' && accept ? { text } : {}) }).then((r) => apply(view, r));
  return html`<div class="br-bar br-alt br-dialog" role="alertdialog" aria-label=${L('Диалог страницы', 'Page dialog')}>
    <${I} d=${IC.warn} /><button class="br-msg" aria-haspopup="dialog" data-tip=${L('Показать весь текст', 'Show the whole text')} onClick=${(e: MouseEvent) => setFull(full ? null : (e.currentTarget as HTMLElement))}>${message()}</button>
    ${full && html`<${Popover} opener=${full} role="dialog" label=${L('Текст диалога', 'Dialog text')} cls="br-full" onClose=${() => setFull(null)}>${message()}<//>`}
    ${d.type === 'prompt' && html`<input class="br-input" value=${text} aria-label=${L('Ответ', 'Answer')} onInput=${(e: Event) => setText((e.target as HTMLInputElement).value)} />`}
    <${Button} small kind="primary" onClick=${() => answer(true)}>${L('ОК', 'OK')}<//>
    ${d.type !== 'alert' && html`<${Button} small onClick=${() => answer(false)}>${L('Отмена', 'Cancel')}<//>`}
  </div>`;
}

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
  return html`<${IconButton} small cls="br-mocks" icon=${IC.swap} label=${label} aria-haspopup="menu" onClick=${list}><span>${st.mocks.length}</span><//>`;
}

export function BrowserPanel({ s }: ViewProps): VNode | null {
  const st = svc('browser').of(s).value;
  // A first page is listed a moment before it becomes the active one.
  const tab = st.tabs.find((t) => t.id === st.activeTabId);
  return isLive(s) && tab ? html`<${LivePanel} key=${s.id} view=${s} st=${st} tab=${tab} />` : null;
}

function LivePanel({ view, st, tab }: { view: LiveView; st: BrowserState; tab: BrowserTabState }): VNode {
  const area = useRef<HTMLDivElement>(null);
  const { rect, covered } = usePageArea(area);
  const [address, setAddress] = useState<string | null>(null);
  /** The address entered last, while its page loads. */
  const [going, setGoing] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);

  const failed = tab.loading ? null : tab.failed;
  // The native view follows the page area; it is hidden while covered, while it has no page, and when the panel goes away.
  const shown = rect && !covered && !failed ? rect : null;
  useEffect(() => {
    void call('browser.setView', { sessionId: shown && view.id, area: shown });
  }, [shown?.x, shown?.y, shown?.width, shown?.height, view.id]);
  useEffect(() => () => void call('browser.setView', { sessionId: null, area: null }), []);
  useEffect(() => {
    setAddress(null);
    setGoing(null);
  }, [tab.id, tab.url]);
  // Also a load that left the page as it was: stopped, a download, the same address.
  useEffect(() => { if (!tab.loading) setGoing(null); }, [tab.loading]);

  const em = st.emulation;
  const go = async (target: string) => {
    if (!target.trim()) return;
    // What was typed stays, to be corrected.
    const url = normalizeAddress(target);
    if (!url) return toast(L('Это не адрес страницы. Введите, например, localhost:5173 или example.com.', 'Not a page address. Enter one like localhost:5173 or example.com.'));
    setGoing(url);
    setAddress(null);
    if (!apply(view, await call('browser.navigate', { sessionId: view.id, tabId: tab.id, target }))) setGoing(null);
  };
  const nav = (target: 'back' | 'forward' | 'reload' | 'stop') => void call('browser.navigate', { sessionId: view.id, tabId: tab.id, target }).then((r) => apply(view, r));
  const pick = () => void call('browser.pick', { sessionId: view.id, on: !st.picking }).then((r) => apply(view, r));
  useEscape(pick, st.picking);
  const closeCustom = () => {
    // Esc closes the form from the composer too, where the focus stays.
    const inside = document.activeElement?.closest('.br-bar');
    setCustom(false);
    if (inside) focusBar('.br-device');
  };
  const more = (e: MouseEvent) => openMenu(e, L('Ещё', 'More'), [
    { label: T('Открыть в системном браузере', 'Open in the system browser'), icon: IC.external, run: () => void call('browser.openExternal', { sessionId: view.id, tabId: tab.id }).then((r) => { if (!r.ok) toast(r.error); }) },
    { label: T('Инструменты разработчика', 'Developer tools'), icon: IC.term, run: () => void call('browser.devtools', { sessionId: view.id, tabId: tab.id }) },
    { label: T('Очистить данные браузера…', 'Clear browser data…'), icon: IC.trash, danger: true, run: askClearBrowserData },
  ]);
  const vp = emulatedViewport(em);
  const frame = vp && rect ? fitDevice(rect, vp) : null;

  // The native page view would cover a tooltip below the bar.
  return html`<div class="br" data-tip-above>
    ${st.dialog ? html`<${DialogBar} key=${`${tab.id}:${st.dialog.message}`} view=${view} tab=${tab} st=${st} />`
    : custom ? html`<${CustomSize} view=${view} tab=${tab} em=${em} close=${closeCustom} />`
    : html`<div class="br-bar">
      <${IconButton} small icon=${IC.back} disabled=${!tab.canGoBack} label=${L('Назад', 'Back')} onClick=${() => nav('back')} />
      <${IconButton} small icon=${IC.forward} disabled=${!tab.canGoForward} label=${L('Вперёд', 'Forward')} onClick=${() => nav('forward')} />
      ${tab.loading
        ? html`<${IconButton} small icon=${IC.x} label=${L('Остановить', 'Stop')} onClick=${() => nav('stop')} />`
        : html`<${IconButton} small icon=${IC.refresh} label=${L('Обновить', 'Reload')} onClick=${() => nav('reload')} />`}
      <form class="br-addr" onSubmit=${(e: Event) => { e.preventDefault(); void go(address ?? going ?? tab.url); }}>
        <input id="br-address" value=${address ?? going ?? (tab.url !== 'about:blank' ? tab.url : '')} placeholder=${L('Адрес, например localhost:5173', 'Address, like localhost:5173')} aria-label=${L('Адрес страницы', 'Page address')} spellcheck=${false}
          onInput=${(e: Event) => setAddress((e.target as HTMLInputElement).value)} onFocus=${(e: Event) => (e.target as HTMLInputElement).select()} onKeyDown=${(e: KeyboardEvent) => { if (e.key !== 'Escape' || e.isComposing) return; e.preventDefault(); e.stopPropagation(); setAddress(null); (e.target as HTMLInputElement).blur(); }} />
      </form>
      <${MocksButton} view=${view} tab=${tab} st=${st} />
      <${PickButton} framed cls=${'br-device' + (em.device !== 'responsive' ? ' set' : '')} icon=${em.device === 'responsive' || DEVICES.find((d) => d.id === em.device)?.group === 'laptop' ? IC.monitor : IC.phone} text=${deviceLabel(em)}
        data-tip=${L('Устройство, тема, сеть', 'Device, theme, network')} onClick=${(e: MouseEvent) => deviceMenu(e, view, tab, em, () => {
          setCustom(true);
          focusBar('.br-num');
        })} />
      <${IconButton} small icon=${IC.pointer} aria-pressed=${st.picking} tip=${st.picking ? L('Кликните по элементу страницы — он попадёт в сообщение; Esc — выйти', 'Click an element of the page to add it to the message; Esc to stop') : L(`Выбрать элемент для сообщения (${comboLabel('mod+shift+s')})`, `Pick an element for the message (${comboLabel('mod+shift+s')})`)} label=${L('Выбрать элемент', 'Pick an element')} onClick=${pick} />
      <${IconButton} small icon=${IC.more} label=${L('Ещё', 'More')} aria-haspopup="menu" onClick=${more} />
    </div>`}
    <div class=${'br-page' + (vp ? ' device' : '')} ref=${area}>
      ${failed && html`<div class="br-covered"><div class="br-failed" role="alert"><b>${L('Страница не открылась', 'The page did not open')}</b><span>${failed === 'ERR_CONNECTION_REFUSED' ? L('По этому адресу никто не отвечает. Сервер запущен?', 'Nothing answers at this address. Is the server running?') : failed === PAGE_GONE ? L('Страница аварийно завершилась.', 'The page crashed.') : failed}</span><${Button} small icon=${IC.refresh} onClick=${() => nav('reload')}>${L('Попробовать ещё раз', 'Try again')}<//></div></div>`}
      ${covered && !failed && html`<div class="br-covered">${L('Страница скрыта, пока открыто меню', 'The page is hidden while a menu is open')}</div>`}
      ${frame && rect && html`<div class="br-frame" style=${{ left: `${frame.x - rect.x - 1}px`, top: `${frame.y - rect.y - 1}px`, width: `${frame.width + 2}px`, height: `${frame.height + 2}px` }}></div>
        <div class="br-size" style=${{ top: `${frame.y - rect.y + frame.height + 6}px` }}>${vp!.width} × ${vp!.height}${frame.scale < 1 ? ` · ${Math.round(frame.scale * 100)}%` : ''}</div>`}
    </div>
  </div>`;
}
