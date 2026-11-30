/**
 * Settings sections: General (language, theme, about, data folder, update check), Providers, Agent (pi
 * settings and model defaults), Features (the feature manager).
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { DEFAULT_IDLE_STOP_MINUTES, IDLE_STOP_CHOICES, LANGUAGES, LATEST_RELEASE_PAGE, OPENCODE_GO, parseModelRef, THEMES, type AgentSettings, type Language, type Theme, type ProviderKeyStatus, type UpdateCheck } from '../../shared/api.ts';
import type { AppError, Result } from '../../shared/errors.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { MAX_SUBAGENT_DEPTH } from '../../shared/subagents.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { modelGroups } from '../logic/models.ts';
import { L, LANGUAGE_NAMES, locale, T, tx, type Tx } from '../i18n.ts';
import type { Host, FeatureDef } from '../kernel.ts';
import { errorText } from '../logic/errors.ts';
import type { ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { EFFORT_LABEL, ErrorCard } from './items.ts';
import { toast } from './state.ts';
import { Field, NumIn, Seg, Toggle } from './widgets.ts';

/** `title` replaces the code's generic title when the code is shared by several calls (`network`). */
function InlineError({ error, title }: { error: AppError | null; title?: string }): VNode | null {
  if (!error) return null;
  return html`<div class="p-note err">${title ?? tx(errorText(error).title)}${error.message ? `: ${error.message}` : ''}</div>`;
}

/** Update check by button only (one request to GitHub); a new version is downloaded by hand. */
function UpdateCheckRow({ current }: { current: string }): VNode {
  const [busy, setBusy] = useState(false);
  const [r, setR] = useState<Result<UpdateCheck> | null>(null);
  async function check() {
    setBusy(true);
    setR(await call('updates.check'));
    setBusy(false);
  }
  const found = r?.ok ? r.value : null;
  const openPage = async () => {
    const opened = await call('system.openExternal', { url: LATEST_RELEASE_PAGE });
    if (!opened.ok) toast(opened.error);
  };
  return html`<div class="upd">
    <div class="row">
      <button class="btn sm" disabled=${busy} onClick=${() => void check()}><${I} d=${IC.refresh} />${busy ? L('Проверяю…', 'Checking…') : L('Проверить обновления', 'Check for updates')}</button>
      <button class=${'btn sm' + (found?.newer ? ' primary' : '')} onClick=${() => void openPage()}><${I} d=${IC.external} />${found?.newer ? L('Открыть страницу релиза', 'Open the release page') : L('Релизы на GitHub', 'Releases on GitHub')}</button>
    </div>
    ${found?.newer && html`<div class="p-note">
      <b>${L(`Доступна версия ${found.latest}`, `Version ${found.latest} is available`)}</b>${found.publishedAt ? ` · ${new Date(found.publishedAt).toLocaleDateString(locale.value)}` : ''}.
      ${found.assets.length > 0 ? html`${L(' Скачайте ', ' Download ')}${found.assets.map((name, i) => html`${i > 0 ? L(' или ', ' or ') : ''}<code>${name}</code>`)}${L(' со страницы релиза и установите поверх текущей версии.', ' from the release page and install it over this version.')}`
        : L(' Для этой системы в релизе нет файла.', ' The release has no file for this system.')}
      ${L(' Сессии, ключи и настройки останутся: они хранятся в папке данных.', ' Sessions, keys and settings stay: they live in the data folder.')}
    </div>`}
    ${found && !found.newer && html`<div class="p-note">${L(`Установлена последняя версия (${current}).`, `This is the latest version (${current}).`)}</div>`}
    <${InlineError} error=${r && !r.ok ? r.error : null} title=${L('Не удалось проверить обновления', 'Could not check for updates')} />
    <div class="p-note">${L('Приложение не проверяет обновления само: только эта кнопка, один запрос к api.github.com.', 'The app never checks for updates on its own: only this button, one request to api.github.com.')}</div>
  </div>`;
}

const THEME_NAMES: Record<Theme, Tx> = { system: T('Системная', 'System'), light: T('Светлая', 'Light'), dark: T('Тёмная', 'Dark') };

export function GeneralSettings(): VNode {
  const app = svc('app');
  const sys = app?.system.value;
  const setLang = (v: Language) => {
    locale.value = v;
    void app?.setSettings({ language: v });
  };
  return html`
    <section class="set-sec"><h4 class="set-h">${L('Язык интерфейса', 'Interface language')}</h4>
      <${Seg} label=${L('Язык интерфейса', 'Interface language')} value=${locale.value} options=${LANGUAGES.map((v) => [v, LANGUAGE_NAMES[v]] as const)} onChange=${setLang} />
      <div class="p-note">${L('Интерфейс переключается сразу. История чатов остаётся на том языке, на котором написана.', 'The interface switches at once. Chat history stays in the language it was written in.')}</div>
    </section>
    <section class="set-sec"><h4 class="set-h">${L('Тема', 'Theme')}</h4>
      <${Seg} label=${L('Тема', 'Theme')} value=${app?.settings.value?.theme ?? 'system'} options=${THEMES.map((v) => [v, tx(THEME_NAMES[v])] as const)} onChange=${(v: Theme) => void app?.setSettings({ theme: v })} />
      <div class="p-note">${L('Системная следует за оформлением ОС и меняется вместе с ним.', 'System follows the OS appearance and changes with it.')}</div>
    </section>
    <section class="set-sec"><h4 class="set-h">${L('Процессы pi', 'pi processes')}</h4>
      <${Field} id="idle-stop" label=${L('Останавливать простаивающий pi через', 'Stop idle pi after')}
        hint=${L('Каждая открытая сессия держит свой процесс pi (около 45 МБ). Остановленный pi снова запускается из файла сессии при следующем действии; идущий ход не прерывается.', 'Every open session keeps its own pi process (about 45 MB). A stopped pi starts again from the session file on the next action; a running turn is never interrupted.')}>
        <select id="idle-stop" class="sel" value=${String(app?.settings.value?.idleStopMinutes ?? DEFAULT_IDLE_STOP_MINUTES)} onChange=${(e: Event) => void app?.setSettings({ idleStopMinutes: Number((e.target as HTMLSelectElement).value) })}>
          ${IDLE_STOP_CHOICES.map((m) => html`<option value=${String(m)}>${m === 0 ? L('Никогда', 'Never') : L(`${m} мин`, `${m} min`)}</option>`)}
        </select><//>
    </section>
    ${sys && html`<section class="set-sec"><h4 class="set-h">${L('О приложении', 'About')}</h4>
      <ul class="set-list">
        <li><b>nullcode ${sys.appVersion}</b> · pi ${sys.piVersion} · Electron ${sys.versions.electron} · ${sys.platform} ${sys.arch}</li>
        <li>${L('Все данные приложения: ', 'All app data: ')}<code>${sys.dataDir}</code></li>
        ${(!sys.tools.fd || !sys.tools.rg) && html`<li class="warn-t">${L('Нет встроенных fd или rg: список файлов «@» и быстрый поиск недоступны (pnpm fetch-tools).', 'The bundled fd or rg is missing: the "@" file list and fast search are unavailable (pnpm fetch-tools).')}</li>`}
      </ul>
      <div class="row"><button class="btn sm" onClick=${() => void call('system.revealDataFolder')}><${I} d=${IC.folder} />${L('Показать папку данных', 'Show the data folder')}</button></div>
      <${UpdateCheckRow} current=${sys.appVersion} />
      ${sys.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    </section>`}`;
}

function KeyRow({ p }: { p: ProviderKeyStatus }): VNode {
  const app = svc('app');
  const [editing, setEditing] = useState(!p.configured);
  const [val, setVal] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = p.configured;
  async function save() {
    const v = val.trim();
    if (!v) return;
    setBusy(true);
    const r = await call('secrets.set', { provider: p.id, key: v });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    if (app) app.secrets.value = r.value;
    setError(null);
    setVal('');
    setEditing(false);
    setShow(false);
  }
  async function remove() {
    setBusy(true);
    const r = await call('secrets.remove', { provider: p.id });
    setBusy(false);
    if (!r.ok) setError(r.error);
    else if (app) app.secrets.value = r.value;
    setEditing(true);
  }
  return html`<div class="key-row">
    <div class="key-top">
      <b>${p.name}</b>
      ${saved ? html`<span class="st on">${L('ключ сохранён', 'key saved')}</span><code class="key-mask">••••${p.last4}</code>`
        : html`<span class="st off">${L('ключа нет', 'no key')}</span>`}
      <span class="grow"></span>
      ${saved && !editing && html`<button class="btn sm" disabled=${busy} onClick=${() => setEditing(true)}>${L('Заменить', 'Replace')}</button><button class="btn sm" disabled=${busy} onClick=${() => void remove()}>${L('Удалить', 'Remove')}</button>`}
    </div>
    ${editing && html`<div class="key-form">
      <input id=${'key-' + p.id} type=${show ? 'text' : 'password'} autocomplete="off" spellcheck=${false} placeholder=${L('Вставьте API-ключ', 'Paste the API key')}
        aria-label=${L('API-ключ ', 'API key ') + p.name} value=${val} onInput=${(e: Event) => setVal((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter') void save(); }} />
      <button class="btn sm" onClick=${() => setShow((v) => !v)}>${show ? L('Скрыть', 'Hide') : L('Показать', 'Show')}</button>
      <button class="btn sm primary" disabled=${!val.trim() || busy} onClick=${() => void save()}>${L('Сохранить', 'Save')}</button>
      ${saved && html`<button class="btn sm" onClick=${() => { setEditing(false); setVal(''); }}>${L('Отмена', 'Cancel')}</button>`}
    </div>`}
    <${InlineError} error=${error} />
    <div class="p-note">${L('Переменная для pi: ', 'Variable for pi: ')}<code>${p.env}</code>${p.savedAt ? ` · ${L('сохранён ', 'saved ')}${new Date(p.savedAt).toLocaleString(locale.value)}` : ''}</div>
  </div>`;
}

export function KeysSettings(): VNode {
  const app = svc('app');
  useEffect(() => { void app?.refreshSecrets(); }, []);
  const st = app?.secrets.value;
  // Providers with a key come first. The order is taken once per opening, so a row does not jump on Save or Remove.
  const order = useRef<string[] | null>(null);
  if (!st) return html`<div class="p-note">${L('Загружаю…', 'Loading…')}</div>`;
  order.current ??= [...st.providers].sort((a, b) => Number(b.configured) - Number(a.configured)).map((p) => p.id);
  const rank = (id: string) => { const i = order.current!.indexOf(id); return i < 0 ? Infinity : i; };
  const providers = [...st.providers].sort((a, b) => rank(a.id) - rank(b.id));
  return html`
    <section class="set-sec">
      ${st.weak && html`<div class="p-note warn">${L('Системного хранилища секретов нет: Electron хранит ключ почти открыто (basic_text). Установите GNOME Keyring или KWallet.', 'There is no OS secret store: Electron keeps the key almost in plain text (basic_text). Install GNOME Keyring or KWallet.')}</div>`}
      ${!st.encryptionAvailable && html`<div class="p-note warn">${tx(errorText({ code: 'encryption-unavailable', message: '' }).hint)}</div>`}
      ${providers.map((p) => html`<${KeyRow} key=${p.id} p=${p} />`)}
    </section>`;
}

type AgentState = { values: AgentSettings; defaults: AgentSettings };

export function AgentSettingsSection(): VNode {
  const app = svc('app');
  const [st, setSt] = useState<AgentState | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [modelsBusy, setModelsBusy] = useState(false);
  useEffect(() => { void call('agentSettings.get').then((r) => (r.ok ? setSt(r.value) : setError(r.error))); }, []);
  const set = async (patch: Partial<AgentSettings>) => {
    const r = await call('agentSettings.set', patch);
    if (r.ok) {
      setSt(r.value);
      setError(null);
    } else setError(r.error);
  };
  const reset = async () => {
    const r = await call('agentSettings.reset');
    if (r.ok) setSt(r.value);
    else setError(r.error);
  };
  const settings = app?.settings.value;
  const catalog = app?.catalog.value;
  const keyed = app?.keyed.value;
  const defaultRef = settings?.defaultModel ?? '';
  const groups = useMemo(() => (keyed ? modelGroups(catalog?.models ?? [], { keyed, query: '' }) : []), [catalog, keyed]);
  const goCount = catalog?.models.filter((m) => m.provider === OPENCODE_GO).length ?? 0;
  const defModel = app?.model(settings?.defaultModel);
  // The saved default may belong to a provider without a key: shown as a disabled entry, never replaced silently.
  const offered = groups.some((g) => g.models.some((m) => m.ref === defaultRef));
  const levels: readonly ThinkingLevel[] = defModel?.effortLevels ?? THINKING_LEVELS;
  const p = st?.values;
  const sourceText = catalog ? (catalog.source === 'live' ? L('загружен сейчас', 'fetched now') : catalog.source === 'cache' ? L('из сохранённой копии', 'from the saved copy') : L('встроенный в pi', 'built into pi')) : '';
  return html`
    <section class="set-sec">
      <h4 class="set-h">${L('Модель', 'Model')}</h4>
      <${Field} id="def-model" label=${L('Модель по умолчанию', 'Default model')} setting="defaultModel">
        <select id="def-model" class="sel" value=${defaultRef} onChange=${(e: Event) => void app?.setSettings({ defaultModel: (e.target as HTMLSelectElement).value })}>
          ${!offered && html`<option value=${defaultRef} disabled>${`${defModel?.name ?? parseModelRef(defaultRef).id} — ${L('провайдер не подключён', 'provider not connected')}`}</option>`}
          ${groups.map((g) => html`<optgroup label=${g.name}>${g.models.map((m) => html`<option value=${m.ref}>${m.name}</option>`)}</optgroup>`)}</select><//>
      <${Field} id="def-effort" label=${L('Уровень усилий по умолчанию', 'Default effort')} setting="defaultThinkingLevel">
        <select id="def-effort" class="sel" value=${settings?.defaultEffort ?? 'medium'} onChange=${(e: Event) => void app?.setSettings({ defaultEffort: (e.target as HTMLSelectElement).value as ThinkingLevel })}>
          ${levels.map((l) => html`<option value=${l}>${tx(EFFORT_LABEL[l])}</option>`)}</select><//>
      <div class="row"><span class="p-note">${L('Список моделей OpenCode Go: ', 'OpenCode Go model list: ')}${goCount} · ${sourceText}${catalog?.fetchedAt ? ` · ${new Date(catalog.fetchedAt).toLocaleString(locale.value)}` : ''}</span>
        <button class="btn sm" disabled=${modelsBusy} onClick=${async () => { setModelsBusy(true); const e = await app?.refreshModels(); setModelsBusy(false); if (e) setError(e); }}><${I} d=${IC.refresh} />${L('Обновить', 'Refresh')}</button></div>
      ${catalog?.error && html`<div class="p-note warn">${tx(errorText(catalog.error).hint)}</div>`}
    </section>
    <${InlineError} error=${error} />
    ${p && html`
    <section class="set-sec">
      <h4 class="set-h">${L('Сжатие контекста', 'Context compaction')}</h4>
      <${Field} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')} setting="compaction.enabled"><${Toggle} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')} on=${p.compactionEnabled} onChange=${(v: boolean) => void set({ compactionEnabled: v })} /><//>
      <${Field} id="cmp-keep" label=${L('Оставлять последние, токенов', 'Keep recent, tokens')} hint=${L('Эта часть разговора остаётся дословно, остальное заменяет сводка.', 'This part stays verbatim; the rest is replaced by a summary.')} setting="compaction.keepRecentTokens"><${NumIn} id="cmp-keep" value=${p.keepRecentTokens} step=${1000} onChange=${(v: number) => void set({ keepRecentTokens: v })} /><//>
      <${Field} id="cmp-res" label=${L('Запас под ответ, токенов', 'Reserve for the reply, tokens')} hint=${L('Сжатие начинается, когда до конца окна остаётся меньше этого.', 'Compaction starts when less than this is left in the window.')} setting="compaction.reserveTokens"><${NumIn} id="cmp-res" value=${p.reserveTokens} step=${1024} onChange=${(v: number) => void set({ reserveTokens: v })} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Ошибки провайдера', 'Provider errors')}</h4>
      <${Field} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')} setting="retry.enabled"><${Toggle} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')} on=${p.retryEnabled} onChange=${(v: boolean) => void set({ retryEnabled: v })} /><//>
      <${Field} id="rt-n" label=${L('Число попыток', 'Attempts')} setting="retry.maxRetries"><${NumIn} id="rt-n" value=${p.maxRetries} onChange=${(v: number) => void set({ maxRetries: v })} /><//>
      <${Field} id="rt-d" label=${L('Первая пауза, мс', 'First delay, ms')} setting="retry.baseDelayMs"><${NumIn} id="rt-d" value=${p.baseDelayMs} step=${500} onChange=${(v: number) => void set({ baseDelayMs: v })} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Окружение', 'Environment')}</h4>
      <${Field} id="sh" label=${L('Оболочка для bash', 'Shell for bash')} hint=${L('Полный путь. Пусто — системная по умолчанию (в Windows найденный Git Bash).', 'A full path. Empty means the system default (the detected Git Bash on Windows).')} setting="shellPath"><input id="sh" class="txt" placeholder="/bin/zsh" value=${p.shellPath} onChange=${(e: Event) => void set({ shellPath: (e.target as HTMLInputElement).value })} /><//>
      <${Field} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')} setting="enableSkillCommands"><${Toggle} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')} on=${p.skillCommands} onChange=${(v: boolean) => void set({ skillCommands: v })} /><//>
      <${Field} id="cm" label="Code mode" hint=${L('Модель вызывает инструменты из скрипта. В pi включён по умолчанию.', 'The model calls tools from a script. On by default in pi.')} setting="codemode.mode">
        <select id="cm" class="sel" value=${p.codemode} onChange=${(e: Event) => void set({ codemode: (e.target as HTMLSelectElement).value as AgentSettings['codemode'] })}>
          <option value="on">${L('Включён', 'On')}</option><option value="only">${L('Только code mode', 'Code mode only')}</option><option value="off">${L('Выключен', 'Off')}</option></select><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Интернет', 'Web')}</h4>
      <${Field} id="web" label=${L('Поиск и чтение страниц', 'Search and read pages')} hint=${L('Инструменты web_search и web_fetch, в проектах и в «Просто чате». Запросы и адреса страниц уходят в сервис Exa (mcp.exa.ai), без ключа.', 'The web_search and web_fetch tools, in projects and in "Just chat". Queries and page URLs go to the Exa service (mcp.exa.ai), without a key.')}><${Toggle} id="web" label=${L('Поиск и чтение страниц', 'Search and read pages')} on=${p.webTools} onChange=${(v: boolean) => void set({ webTools: v })} /><//>
      <${Field} id="browser" label=${L('Встроенный браузер', 'Built-in browser')} hint=${L('Инструменты browser_* в проектах: агент открывает страницы во вкладке «Браузер», кликает, заполняет формы, читает консоль и сеть. Страницы грузятся с вашего компьютера; профиль отдельный и живёт в памяти до выхода.', 'The browser_* tools in projects: the agent opens pages in the Browser tab, clicks, fills forms, reads the console and network. Pages load from your computer; the profile is separate and lives in memory until you quit.')}><${Toggle} id="browser" label=${L('Встроенный браузер', 'Built-in browser')} on=${p.browserTools} onChange=${(v: boolean) => void set({ browserTools: v })} /><//>
      <${Field} id="browser-clear" label=${L('Данные браузера', 'Browser data')} hint=${L('Cookies, кэш и хранилище всех вкладок во всех сессиях; открытые страницы перезагрузятся.', 'Cookies, cache and storage of every tab in every session; open pages reload.')}><button id="browser-clear" class="btn sm" onClick=${async () => { const r = await call('browser.clearData'); toast(r.ok ? L('Данные браузера удалены', 'Browser data cleared') : r.error); }}>${L('Очистить', 'Clear')}</button><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Субагенты', 'Subagents')}</h4>
      <${Field} id="sa-depth" label=${L('Глубина вложенности', 'Nesting depth')} hint=${L('0 — субагентов нет. 1 — субагенты не запускают своих. 2 и больше — столько уровней ниже основного чата.', '0: no subagents. 1: subagents cannot start their own. 2 or more: that many levels below the main chat.')}>
        <${NumIn} id="sa-depth" value=${p.subagentDepth} min=${0} max=${MAX_SUBAGENT_DEPTH} onChange=${(v: number) => void set({ subagentDepth: v })} /><//>
    </section>
    <div class="p-note">${L('Значения записываются в settings.json папки pi внутри данных приложения; изменения перезапускают процессы pi (идущий ход и работающие субагенты сначала заканчивают).', "Values are written to settings.json in the pi folder inside the app data; changes restart the pi processes (a running turn and working subagents finish first).")}</div>
    <div class="row"><button class="btn" onClick=${() => void reset()}>${L('Вернуть значения pi по умолчанию', 'Restore pi defaults')}</button></div>`}`;
}

/** Registration kinds in the feature manager. */
const REG_LABEL: Record<string, Tx> = {
  'ui.items': T('элемент', 'item'), 'ui.panels': T('панель', 'panel'), 'ui.composer': T('кнопка', 'control'), 'ui.sidebar': T('ссылка', 'link'),
  'ui.completers': T('подсказки', 'completer'), 'ui.settings': T('настройка', 'setting'), 'ui.overlays': T('окно', 'overlay'),
  'ui.messageActions': T('действие', 'action'), 'ui.empty': T('карточка', 'card'), commands: T('команда', 'command'),
  'ui.errorActions': T('действие ошибки', 'error action'), 'ui.keys': T('клавиша', 'shortcut'),
  service: T('сервис', 'service'), hook: T('хук', 'hook'), on: T('слушает', 'listens'),
};
const ST_LABEL: Record<string, Tx> = { on: T('загружен', 'loaded'), off: T('выключен', 'off'), blocked: T('ждёт зависимость', 'waiting on dependency'), error: T('ошибка', 'error') };

function FeatureCard({ d, host }: { d: FeatureDef; host: Host }): VNode {
  const st = host.state.value[d.id] ?? { status: 'off' as const };
  const on = st.status === 'on';
  return html`<div class=${'pm' + (on ? '' : ' off')}>
    <div class="pm-n">${tx(d.name)}<code>${d.id}</code><span class=${'st ' + st.status}>${tx(ST_LABEL[st.status])}</span></div>
    <div class="pm-d">${tx(d.desc)}</div>
    <button class="switch" role="switch" aria-label=${tx(d.name)} aria-checked=${!!(d.required || host.enabled.value[d.id])} disabled=${!!d.required} onClick=${() => host.toggle(d.id)}></button>
    <div class="pm-meta">
      ${(d.deps ?? []).length > 0 && html`<span class="p-note">${L('зависит от:', 'depends on:')}</span>`}
      ${(d.deps ?? []).map((x) => html`<span class="chip">${x}</span>`)}
      ${st.status === 'blocked' && html`<span class="p-note">· ${L('выключено', 'off')}: ${st.missing.map(host.name).join(', ')}</span>`}
    </div>
    ${st.status === 'on' && st.regs.length > 0 && html`<div class="pm-meta">${st.regs.map(([k, key]) => html`<span class="chip">${tx(REG_LABEL[k]) || k} ${key}</span>`)}</div>`}
    ${st.status === 'error' && html`<div class="pm-err">${st.error}</div>`}
  </div>`;
}

/** The Features section; the host comes from the `feature-host` service. */
export function FeaturesPanel(): VNode | null {
  const host = svc('feature-host');
  if (!host) return null;
  const groups: Array<[string, FeatureDef[]]> = [];
  for (const d of host.defs) {
    const g0 = tx(d.group);
    let g = groups.find((x) => x[0] === g0);
    if (!g) groups.push((g = [g0, []]));
    g[1].push(d);
  }
  const st = Object.values(host.state.value);
  return html`
    <div class="p-note">${L('Всё, кроме ядра, — функции. Каждая регистрирует сервисы, хуки и интерфейс через ctx; выключение снимает все её регистрации и выключает зависимые.', 'Everything except the kernel is a feature. Each one registers services, hooks, and UI through ctx; switching it off removes all its registrations and switches off its dependents.')}</div>
    <div class="pm-sum"><span class="pill">${L('загружено', 'loaded')}: ${st.filter((x) => x.status === 'on').length}</span><span class="pill">${L('выключено', 'off')}: ${st.filter((x) => x.status !== 'on').length}</span></div>
    ${groups.map(([g, list]) => html`<div class="pg"><div class="pg-h">${g}</div><div class="pg">${list.map((d) => html`<${FeatureCard} key=${d.id} d=${d} host=${host} />`)}</div></div>`)}
    <div class="row"><button class="btn" onClick=${() => host.reset()}>${L('Сбросить к умолчаниям', 'Reset to defaults')}</button></div>`;
}

/** Empty-chat card while no provider has a key. */
export function FirstRunCard(_: ViewProps): VNode | null {
  const app = svc('app');
  if (!app?.secrets.value || app.hasKey.value) return null;
  return html`<${ErrorCard} error=${{ code: 'no-api-key', message: '', detail: {} }} />`;
}

/** Empty-chat cards for missing Git Bash (Windows) and an outdated model list. */
export function SystemCards(_: ViewProps): VNode | null {
  const app = svc('app');
  const sys = app?.system.value;
  const catalog = app?.catalog.value;
  return html`
    ${sys?.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    ${catalog?.error && catalog.error.code === 'network' && html`<div class="note warning">${tx(errorText(catalog.error).title)}: ${tx(errorText(catalog.error).hint)}</div>`}`;
}

