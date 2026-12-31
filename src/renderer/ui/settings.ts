import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { LANGUAGES, LATEST_RELEASE_PAGE, parseModelRef, THEMES, type AgentSettings, type Language, type Theme } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { MAX_SUBAGENT_DEPTH } from '../../shared/subagents.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { clampLevel, modelGroups, providerList } from '../logic/models.ts';
import { L, LANGUAGE_NAMES, locale, T, tx, type Tx } from '../i18n.ts';
import { errorText, refusedValue } from '../logic/errors.ts';
import type { ViewProps } from '../types.ts';
import { Button, Field, IC, InlineError, NumIn, Seg, Toggle } from './kit/index.ts';
import { askClearBrowserData } from './browser.ts';
import { EFFORT_LABEL, ErrorCard } from './items.ts';
import { toast } from './state.ts';
import { VoiceSettings } from './voice.ts';

/** Everything here happens on a button only; the state lives in the main process, so a download goes on when Settings close. */
function UpdateRow({ current, platform }: { current: string; platform: string }): VNode {
  const st = svc('app').updates.value;
  const { step, failed } = st;
  const found = st.release;
  const newer = found?.newer ? found : null;
  const mb = (bytes: number) => Math.round(bytes / 1048576);
  const openPage = async () => {
    const opened = await call('system.openExternal', { url: LATEST_RELEASE_PAGE });
    if (!opened.ok) toast(opened.error);
  };
  const main = step === 'checking' ? html`<${Button} small icon=${IC.refresh} disabled>${L('Проверяю…', 'Checking…')}<//>`
    : step === 'downloading' ? html`<${Button} small onClick=${() => void call('updates.cancel')}>${L('Отменить загрузку', 'Cancel the download')}<//>`
    : step === 'installing' ? html`<${Button} small disabled>${L('Устанавливаю…', 'Installing…')}<//>`
    : newer?.installable ? html`<${Button} small kind="primary" onClick=${() => void call('updates.install')}>${L('Обновить', 'Update')}<//>`
    : html`<${Button} small icon=${IC.refresh} onClick=${() => void call('updates.check')}>${L('Проверить обновления', 'Check for updates')}<//>`;
  const failure = { check: L('Не удалось проверить обновления', 'Could not check for updates'), download: L('Не удалось скачать обновление', 'Could not download the update'), install: L('Не удалось установить обновление', 'Could not install the update') };
  return html`<div class="upd">
    <div class="set-row">
      <div class="set-l"><span>nullcode ${current}</span><small><button class="link" onClick=${() => void openPage()}>${L('Что нового', "What's new")}</button></small></div>
      <div class="set-c">
        ${main}
        ${newer && !newer.installable && html`<${Button} small kind="primary" icon=${IC.external} onClick=${() => void openPage()}>${L('Открыть страницу релиза', 'Open the release page')}<//>`}
      </div>
    </div>
    ${newer && html`<div class="p-note">
      <b>${L(`Доступна версия ${newer.latest}`, `Version ${newer.latest} is available`)}</b>${newer.publishedAt ? ` · ${new Date(newer.publishedAt).toLocaleDateString(locale.value)}` : ''}.
      ${step === 'downloading' ? L(` Скачано ${mb(st.received)} из ${mb(st.total)} МБ.`, ` Downloaded ${mb(st.received)} of ${mb(st.total)} MB.`)
        : newer.installable ? ''
        : newer.assets.length > 0 ? html`${L(' Скачайте ', ' Download ')}${newer.assets.map((name, i) => html`${i > 0 ? L(' или ', ' or ') : ''}<code>${name}</code>`)}${L(' со страницы релиза и установите поверх текущей версии.', ' from the release page and install it over this version.')}`
        : L(' Для этой системы в релизе нет файла.', ' The release has no file for this system.')}
      ${newer.installable && step !== 'installing' && html`${platform === 'linux' ? L(' После загрузки система спросит пароль.', ' After the download the system asks for your password.') : ''}${L(' Приложение перезапустится само, и работа агентов прервётся.', ' The app restarts by itself, which stops working agents.')}`}
      ${L(' Сессии, ключи и настройки останутся.', ' Sessions, keys and settings stay.')}
    </div>`}
    ${found && !newer && step === 'idle' && !failed && html`<div class="p-note">${L(`Установлена последняя версия (${current}).`, `This is the latest version (${current}).`)}</div>`}
    <${InlineError} error=${failed?.error ?? null} title=${failed ? failure[failed.during] : ''} />
  </div>`;
}

const THEME_NAMES: Record<Theme, Tx> = { system: T('Системная', 'System'), light: T('Светлая', 'Light'), dark: T('Тёмная', 'Dark') };

export function GeneralSettings(): VNode {
  const app = svc('app');
  const sys = app.system.value;
  const setLang = (v: Language) => {
    locale.value = v;
    void app.setSettings({ language: v });
  };
  return html`
    <section class="set-sec">
      <${Field} id="ui-language" label=${L('Язык интерфейса', 'Interface language')}>
        <select id="ui-language" class="sel" value=${locale.value} onChange=${(e: Event) => setLang((e.target as HTMLSelectElement).value as Language)}>
          ${LANGUAGES.map((v) => html`<option value=${v}>${LANGUAGE_NAMES[v]}</option>`)}
        </select><//>
      <${Field} id="theme" label=${L('Тема', 'Theme')}>
        <${Seg} label=${L('Тема', 'Theme')} value=${app.settings.value?.theme ?? 'system'} options=${THEMES.map((v) => [v, tx(THEME_NAMES[v])] as const)} onChange=${(v: Theme) => void app.setSettings({ theme: v })} /><//>
    </section>
    <${VoiceSettings} />
    ${sys && html`<section class="set-sec"><h4 class="set-h">${L('О приложении', 'About')}</h4>
      <${UpdateRow} current=${sys.appVersion} platform=${sys.platform} />
      <div class="set-row">
        <div class="set-l"><span>${L('Данные приложения', 'App data')}</span><small>${L('Сессии, настройки и ключи', 'Sessions, settings and keys')}</small></div>
        <div class="set-c"><${Button} small icon=${IC.folder} onClick=${() => void call('system.revealDataFolder')}>${L('Открыть папку', 'Open folder')}<//></div>
      </div>
      ${(!sys.tools.fd || !sys.tools.rg) && html`<div class="p-note warn">${L('Нет встроенных fd или rg: список файлов «@» и быстрый поиск недоступны (pnpm fetch-tools).', 'The bundled fd or rg is missing: the "@" file list and fast search are unavailable (pnpm fetch-tools).')}</div>`}
      ${sys.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    </section>`}`;
}

type AgentState = { values: AgentSettings; defaults: AgentSettings };

export function AgentSettingsSection(): VNode {
  const app = svc('app');
  const [st, setSt] = useState<AgentState | null>(null);
  /** `title`: the field whose value was refused, as the page names it. */
  const [failed, setFailed] = useState<{ error: AppError; title?: string } | null>(null);
  useEffect(() => { void call('agentSettings.get').then((r) => (r.ok ? setSt(r.value) : setFailed({ error: r.error }))); }, []);
  const set = async (patch: Partial<AgentSettings>, label?: string) => {
    const r = await call('agentSettings.set', patch);
    if (r.ok) {
      setSt(r.value);
      setFailed(null);
      return;
    }
    const why = label ? refusedValue(r.error) : null;
    setFailed(why ? { error: { ...r.error, message: tx(why) }, title: label! } : { error: r.error });
  };
  const num = (key: 'keepRecentTokens' | 'reserveTokens' | 'maxRetries' | 'baseDelayMs' | 'subagentDepth', id: string, label: string, rest: { hint?: string; step?: number; max?: number }) => {
    const { step, max, ...field } = rest;
    return html`<${Field} id=${id} label=${label} ...${field}><${NumIn} id=${id} value=${p![key]} step=${step} max=${max} onChange=${(v: number) => void set({ [key]: v }, label)} /><//>`;
  };
  const reset = async () => {
    const r = await call('agentSettings.reset');
    if (r.ok) setSt(r.value);
    setFailed(r.ok ? null : { error: r.error });
  };
  const settings = app.settings.value;
  const catalog = app.catalog.value;
  const keyed = app.keyed.value;
  const defaultRef = settings?.defaultModel ?? '';
  const groups = useMemo(() => (keyed ? modelGroups(catalog?.models ?? [], { keyed, query: '' }, providerList(catalog)) : []), [catalog, keyed]);
  const defModel = app.model(settings?.defaultModel);
  // The saved default may belong to a provider without a key: shown as a disabled entry, never replaced silently.
  const offered = groups.some((g) => g.models.some((m) => m.ref === defaultRef));
  const levels: readonly ThinkingLevel[] = defModel?.effortLevels ?? THINKING_LEVELS;
  const p = st?.values;
  const shellLabel = L('Оболочка для bash', 'Shell for bash');
  const bash = app.system.value?.gitBash;
  // What pi takes for an empty setting (its `getShellConfig`).
  const defaultShell = bash?.status === 'found' ? bash.path : bash?.status === 'missing' ? '' : '/bin/bash';
  return html`
    <section class="set-sec">
      <h4 class="set-h">${L('Модель', 'Model')}</h4>
      <${Field} id="def-model" label=${L('Модель по умолчанию', 'Default model')}>
        <select id="def-model" class="sel" value=${defaultRef} onChange=${(e: Event) => void app.setSettings({ defaultModel: (e.target as HTMLSelectElement).value })}>
          ${!offered && html`<option value=${defaultRef} disabled>${`${defModel?.name ?? parseModelRef(defaultRef).id} — ${L('провайдер не подключён', 'provider not connected')}`}</option>`}
          ${groups.map((g) => html`<optgroup label=${g.name}>${g.models.map((m) => html`<option value=${m.ref}>${m.name}</option>`)}</optgroup>`)}</select><//>
      <${Field} id="def-effort" label=${L('Уровень усилий по умолчанию', 'Default effort')}>
        <select id="def-effort" class="sel" disabled=${levels.length <= 1} value=${clampLevel(levels, settings?.defaultEffort ?? 'medium')} onChange=${(e: Event) => void app.setSettings({ defaultEffort: (e.target as HTMLSelectElement).value as ThinkingLevel })}>
          ${levels.map((l) => html`<option value=${l}>${tx(EFFORT_LABEL[l])}</option>`)}</select><//>
    </section>
    <${InlineError} error=${failed?.error ?? null} title=${failed?.title} />
    ${p && html`
    <section class="set-sec">
      <h4 class="set-h">${L('Инструменты', 'Tools')}</h4>
      <${Field} id="web" label=${L('Поиск в интернете', 'Web search')} hint=${L('Запросы и адреса страниц уходят в сервис Exa.', 'Queries and page URLs go to the Exa service.')}><${Toggle} id="web" label=${L('Поиск в интернете', 'Web search')} on=${p.webTools} onChange=${(v: boolean) => void set({ webTools: v })} /><//>
      <${Field} id="browser" label=${L('Встроенный браузер', 'Built-in browser')} hint=${L('Агент может открывать страницы во встроенном браузере и работать с ними.', 'The agent can open pages in the built-in browser and work with them.')}><${Toggle} id="browser" label=${L('Встроенный браузер', 'Built-in browser')} on=${p.browserTools} onChange=${(v: boolean) => void set({ browserTools: v })} /><//>
      <${Field} id="browser-clear" label=${L('Данные браузера', 'Browser data')} hint=${L('Cookies и кэш всех вкладок.', 'Cookies and cache of every tab.')}><${Button} id="browser-clear" small onClick=${askClearBrowserData}>${L('Очистить', 'Clear')}<//><//>
      <${Field} id="sb-gh" label=${L('GitHub из песочницы', 'GitHub from the sandbox')} hint=${L('Агент получает ваш токен gh со всеми правами, включая push.', 'The agent gets your gh token with all its rights, push included.')}><${Toggle} id="sb-gh" label=${L('GitHub из песочницы', 'GitHub from the sandbox')} on=${p.sandboxGithub} onChange=${(v: boolean) => void set({ sandboxGithub: v })} /><//>
      ${num('subagentDepth', 'sa-depth', L('Вложенность субагентов', 'Subagent nesting'), { hint: L('0 — без субагентов.', '0: no subagents.'), max: MAX_SUBAGENT_DEPTH })}
      <${Field} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')}><${Toggle} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')} on=${p.skillCommands} onChange=${(v: boolean) => void set({ skillCommands: v })} /><//>
      <${Field} id="sh" label=${shellLabel}><input id="sh" class="txt" placeholder=${defaultShell} value=${p.shellPath} onChange=${(e: Event) => void set({ shellPath: (e.target as HTMLInputElement).value }, shellLabel)} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Сжатие контекста', 'Context compaction')}</h4>
      <${Field} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')}><${Toggle} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')} on=${p.compactionEnabled} onChange=${(v: boolean) => void set({ compactionEnabled: v })} /><//>
      ${num('keepRecentTokens', 'cmp-keep', L('Оставлять последние, токенов', 'Keep recent, tokens'), { step: 1000 })}
      ${num('reserveTokens', 'cmp-res', L('Запас под ответ, токенов', 'Reserve for the reply, tokens'), { step: 1024 })}
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Ошибки провайдера', 'Provider errors')}</h4>
      <${Field} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')}><${Toggle} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')} on=${p.retryEnabled} onChange=${(v: boolean) => void set({ retryEnabled: v })} /><//>
      ${num('maxRetries', 'rt-n', L('Число попыток', 'Attempts'), {})}
      ${num('baseDelayMs', 'rt-d', L('Первая пауза, мс', 'First delay, ms'), { step: 500 })}
    </section>
    <div class="row"><${Button} onClick=${() => void reset()}>${L('Вернуть по умолчанию', 'Restore defaults')}<//></div>`}`;
}

export function FirstRunCard(_: ViewProps): VNode | null {
  const app = svc('app');
  if (!app.secrets.value || app.hasKey.value) return null;
  return html`<${ErrorCard} error=${{ code: 'no-api-key', message: '', detail: {} }} />`;
}

export function SystemCards(_: ViewProps): VNode | null {
  const app = svc('app');
  const sys = app.system.value;
  const catalog = app.catalog.value;
  return html`
    ${sys?.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    ${catalog?.error && catalog.error.code === 'network' && html`<div class="note warning">${tx(errorText(catalog.error).title)}: ${tx(errorText(catalog.error).hint)}</div>`}`;
}

