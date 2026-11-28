/**
 * Settings sections: General (language, about, data folder), Keys and providers, Agent (pi
 * settings and model defaults), Plugins (the plugin manager).
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { DEFAULT_IDLE_STOP_MINUTES, IDLE_STOP_CHOICES, LANGUAGES, PROVIDER, type AgentSettings, type Language, type ProviderKeyStatus, type SecretBackend } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, LANGUAGE_NAMES, locale, T, tx, type Tx } from '../i18n.ts';
import type { Host, PluginDef } from '../kernel.ts';
import { errorText } from '../logic/errors.ts';
import type { ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { EFFORT_LABEL, ErrorCard } from './items.ts';
import { Field, NumIn, Toggle } from './widgets.ts';

function InlineError({ error }: { error: AppError | null }): VNode | null {
  if (!error) return null;
  return html`<div class="p-note err">${tx(errorText(error).title)}${error.message ? `: ${error.message}` : ''}</div>`;
}

export function GeneralSettings(): VNode {
  const app = svc('app');
  const sys = app?.system.value;
  const setLang = (v: Language) => {
    locale.value = v;
    void app?.setSettings({ language: v });
  };
  return html`
    <section class="set-sec"><h4 class="set-h">${L('Язык интерфейса', 'Interface language')}</h4>
      <div class="seg" role="radiogroup" aria-label=${L('Язык интерфейса', 'Interface language')}>
        ${LANGUAGES.map((v) => html`<button role="radio" aria-checked=${locale.value === v} class=${'no' + (locale.value === v ? ' on' : '')} onClick=${() => setLang(v)}>${LANGUAGE_NAMES[v]}</button>`)}
      </div>
      <div class="p-note">${L('Интерфейс переключается сразу. История чатов остаётся на том языке, на котором написана.', 'The interface switches at once. Chat history stays in the language it was written in.')}</div>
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
      ${sys.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    </section>`}`;
}

const BACKEND: Record<SecretBackend, Tx> = {
  keychain: T('Связка ключей macOS', 'macOS Keychain'),
  dpapi: T('Windows DPAPI (привязано к вашей учётной записи)', 'Windows DPAPI (tied to your user account)'),
  libsecret: T('Secret Service (GNOME Keyring)', 'Secret Service (GNOME Keyring)'),
  kwallet: T('KWallet', 'KWallet'),
  basic_text: T('без системного хранилища (basic_text)', 'no OS secret store (basic_text)'),
  unknown: T('неизвестно', 'unknown'),
};

function KeyRow({ p }: { p: ProviderKeyStatus }): VNode {
  const app = svc('app');
  const [editing, setEditing] = useState(!p.configured || p.fromEnvironment);
  const [val, setVal] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = p.configured && !p.fromEnvironment;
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
        : p.fromEnvironment ? html`<span class="st on">${L('из окружения', 'from the environment')}</span><code class="key-mask">••••${p.last4}</code>`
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
    ${p.fromEnvironment && html`<div class="p-note">${L('Ключ взят из переменной окружения приложения; сохранённый ключ заменит его.', "The key comes from the app's environment; a saved key replaces it.")}</div>`}
    <div class="p-note">${L('Переменная для pi: ', 'Variable for pi: ')}<code>${p.env}</code>${p.savedAt ? ` · ${L('сохранён ', 'saved ')}${new Date(p.savedAt).toLocaleString(locale.value)}` : ''}</div>
  </div>`;
}

export function KeysSettings(): VNode {
  const app = svc('app');
  useEffect(() => { void app?.refreshSecrets(); }, []);
  const st = app?.secrets.value;
  if (!st) return html`<div class="p-note">${L('Загружаю…', 'Loading…')}</div>`;
  const supported = st.providers.filter((p) => p.supported);
  const later = st.providers.filter((p) => !p.supported);
  return html`
    <section class="set-sec">
      <h4 class="set-h">${L('Провайдеры', 'Providers')}</h4>
      ${supported.map((p) => html`<${KeyRow} key=${p.id} p=${p} />`)}
      ${later.length > 0 && html`<div class="p-note">${L('Позже: ', 'Later: ')}${later.map((p) => p.name).join(', ')}${L('. В этой версии pi получает только ключ OpenCode Go.', '. In this version pi gets only the OpenCode Go key.')}</div>`}
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Как хранятся ключи', 'How keys are stored')}</h4>
      ${st.weak && html`<div class="p-note warn">${L('Системного хранилища секретов нет: Electron хранит ключ почти открыто (basic_text). Установите GNOME Keyring или KWallet.', 'There is no OS secret store: Electron keeps the key almost in plain text (basic_text). Install GNOME Keyring or KWallet.')}</div>`}
      ${!st.encryptionAvailable && html`<div class="p-note warn">${tx(errorText({ code: 'encryption-unavailable', message: '' }).hint)}</div>`}
      <ul class="set-list">
        <li>${L('Ключ шифруется системным хранилищем секретов: ', 'The key is encrypted by the OS secret store: ')}<b>${tx(BACKEND[st.backend])}</b>${L(' (через Electron safeStorage). На диске лежит только зашифрованный блок.', ' (through Electron safeStorage). Only an encrypted blob is on disk.')}</li>
        <li>${L('При запуске pi ключ расшифровывается и передаётся ему в переменной окружения. Файл pi auth.json для ключей не используется.', 'When pi starts, the key is decrypted and passed in an environment variable. The pi auth.json file is not used for keys.')}</li>
        <li>${L('В интерфейсе после сохранения видны только последние 4 символа. Сохранение или удаление ключа перезапускает процессы pi.', 'After saving, the UI shows only the last 4 characters. Saving or removing a key restarts the pi processes.')}</li>
      </ul>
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
  const models = [...(catalog?.models ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const defModel = app?.model(settings?.defaultModel);
  const levels: readonly ThinkingLevel[] = defModel?.effortLevels ?? THINKING_LEVELS;
  const p = st?.values;
  const sourceText = catalog ? (catalog.source === 'live' ? L('загружен сейчас', 'fetched now') : catalog.source === 'cache' ? L('из сохранённой копии', 'from the saved copy') : L('встроенный в pi', 'built into pi')) : '';
  return html`
    <section class="set-sec">
      <h4 class="set-h">${L('Модель', 'Model')}</h4>
      <${Field} id="def-model" label=${L('Модель по умолчанию', 'Default model')} setting="defaultModel">
        <select id="def-model" class="sel" value=${settings?.defaultModel ?? ''} onChange=${(e: Event) => void app?.setSettings({ defaultModel: (e.target as HTMLSelectElement).value })}>
          <optgroup label="OpenCode Go">${models.map((m) => html`<option value=${m.id}>${m.name}</option>`)}</optgroup></select><//>
      <${Field} id="def-effort" label=${L('Уровень усилий по умолчанию', 'Default effort')} setting="defaultThinkingLevel">
        <select id="def-effort" class="sel" value=${settings?.defaultEffort ?? 'medium'} onChange=${(e: Event) => void app?.setSettings({ defaultEffort: (e.target as HTMLSelectElement).value as ThinkingLevel })}>
          ${levels.map((l) => html`<option value=${l}>${tx(EFFORT_LABEL[l])}</option>`)}</select><//>
      <div class="row"><span class="p-note">${L('Список моделей OpenCode Go: ', 'OpenCode Go model list: ')}${models.length} · ${sourceText}${catalog?.fetchedAt ? ` · ${new Date(catalog.fetchedAt).toLocaleString(locale.value)}` : ''}</span>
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
    <div class="p-note">${L('Значения записываются в settings.json папки pi внутри данных приложения; изменения перезапускают процессы pi (идущий ход — после его конца).', "Values are written to settings.json in the pi folder inside the app data; changes restart the pi processes (a running turn first finishes).")}</div>
    <div class="row"><button class="btn" onClick=${() => void reset()}>${L('Вернуть значения pi по умолчанию', 'Restore pi defaults')}</button></div>`}`;
}

/** Registration kinds in the plugin manager. */
const REG_LABEL: Record<string, Tx> = {
  'ui.items': T('элемент', 'item'), 'ui.panels': T('панель', 'panel'), 'ui.composer': T('кнопка', 'control'), 'ui.sidebar': T('ссылка', 'link'),
  'ui.completers': T('подсказки', 'completer'), 'ui.settings': T('настройка', 'setting'), 'ui.overlays': T('окно', 'overlay'),
  'ui.messageActions': T('действие', 'action'), 'ui.empty': T('карточка', 'card'), commands: T('команда', 'command'),
  'ui.errorActions': T('действие ошибки', 'error action'), 'ui.keys': T('клавиша', 'shortcut'),
  service: T('сервис', 'service'), hook: T('хук', 'hook'), on: T('слушает', 'listens'),
};
const ST_LABEL: Record<string, Tx> = { on: T('загружен', 'loaded'), off: T('выключен', 'off'), blocked: T('ждёт зависимость', 'waiting on dependency'), error: T('ошибка', 'error') };

function PluginCard({ d, host }: { d: PluginDef; host: Host }): VNode {
  const [src, setSrc] = useState(false);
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
      <span class="grow"></span>
      <button class="pm-src-btn" aria-expanded=${src} onClick=${() => setSrc((v) => !v)}>${src ? L('Скрыть код', 'Hide code') : L('Код', 'Code')}</button>
    </div>
    ${st.status === 'on' && st.regs.length > 0 && html`<div class="pm-meta">${st.regs.map(([k, key]) => html`<span class="chip">${tx(REG_LABEL[k]) || k} ${key}</span>`)}</div>`}
    ${st.status === 'error' && html`<div class="pm-err">${st.error}</div>`}
    ${src && html`<pre class="pm-src">${'apply' + d.apply.toString().replace(/^apply/, '')}</pre>`}
  </div>`;
}

/** The Plugins section; the host comes from the `plugin-host` service. */
export function PluginsPanel(): VNode | null {
  const host = svc('plugin-host');
  if (!host) return null;
  const groups: Array<[string, PluginDef[]]> = [];
  for (const d of host.defs) {
    const g0 = tx(d.group);
    let g = groups.find((x) => x[0] === g0);
    if (!g) groups.push((g = [g0, []]));
    g[1].push(d);
  }
  const st = Object.values(host.state.value);
  return html`
    <div class="p-note">${L('Всё, кроме ядра, — плагины. Каждый регистрирует сервисы, хуки и интерфейс через ctx; выключение снимает все его регистрации и выключает зависимые.', 'Everything except the kernel is a plugin. Each one registers services, hooks, and UI through ctx; switching it off removes all its registrations and switches off its dependents.')}</div>
    <div class="pm-sum"><span class="pill">${L('загружено', 'loaded')}: ${st.filter((x) => x.status === 'on').length}</span><span class="pill">${L('выключено', 'off')}: ${st.filter((x) => x.status !== 'on').length}</span></div>
    ${groups.map(([g, list]) => html`<div class="pg"><div class="pg-h">${g}</div><div class="pg">${list.map((d) => html`<${PluginCard} key=${d.id} d=${d} host=${host} />`)}</div></div>`)}
    <div class="row"><button class="btn" onClick=${() => host.reset()}>${L('Сбросить к умолчаниям', 'Reset to defaults')}</button></div>`;
}

/** Empty-chat card while no OpenCode key is configured. */
export function FirstRunCard(_: ViewProps): VNode | null {
  const app = svc('app');
  if (!app?.secrets.value || app.hasKey.value) return null;
  return html`<${ErrorCard} error=${{ code: 'no-api-key', message: '', detail: { provider: PROVIDER } }} />`;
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

