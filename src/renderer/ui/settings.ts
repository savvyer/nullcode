import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { DEFAULT_IDLE_STOP_MINUTES, IDLE_STOP_CHOICES, LANGUAGES, LATEST_RELEASE_PAGE, OPENCODE_GO, parseModelRef, THEMES, type AgentSettings, type Language, type Theme } from '../../shared/api.ts';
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
    <div class="row">
      ${main}
      <${Button} small kind=${newer && !newer.installable ? 'primary' : undefined} icon=${IC.external} onClick=${() => void openPage()}>${newer ? L('Открыть страницу релиза', 'Open the release page') : L('Релизы на GitHub', 'Releases on GitHub')}<//>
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
    <${InlineError} error=${failed && failed.error.code !== 'cancelled' ? failed.error : null} title=${failed ? failure[failed.during] : ''} />
    <div class="p-note">${L('Приложение не проверяет и не скачивает обновления само: только по кнопке, с GitHub.', 'The app never checks for or downloads updates on its own: only on a button, from GitHub.')}</div>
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
    <section class="set-sec"><h4 class="set-h">${L('Язык интерфейса', 'Interface language')}</h4>
      <${Seg} label=${L('Язык интерфейса', 'Interface language')} value=${locale.value} options=${LANGUAGES.map((v) => [v, LANGUAGE_NAMES[v]] as const)} onChange=${setLang} />
      <div class="p-note">${L('Интерфейс переключается сразу. История чатов остаётся на том языке, на котором написана.', 'The interface switches at once. Chat history stays in the language it was written in.')}</div>
    </section>
    <section class="set-sec"><h4 class="set-h">${L('Тема', 'Theme')}</h4>
      <${Seg} label=${L('Тема', 'Theme')} value=${app.settings.value?.theme ?? 'system'} options=${THEMES.map((v) => [v, tx(THEME_NAMES[v])] as const)} onChange=${(v: Theme) => void app.setSettings({ theme: v })} />
      <div class="p-note">${L('Системная следует за оформлением ОС и меняется вместе с ним.', 'System follows the OS appearance and changes with it.')}</div>
    </section>
    <${VoiceSettings} />
    <section class="set-sec"><h4 class="set-h">${L('Процессы pi', 'pi processes')}</h4>
      <${Field} id="idle-stop" label=${L('Останавливать простаивающий pi через', 'Stop idle pi after')}
        hint=${L('Каждая открытая сессия держит свой процесс pi (около 45 МБ). Остановленный pi снова запускается из файла сессии при следующем действии; идущий ход не прерывается.', 'Every open session keeps its own pi process (about 45 MB). A stopped pi starts again from the session file on the next action; a running turn is never interrupted.')}>
        <select id="idle-stop" class="sel" value=${String(app.settings.value?.idleStopMinutes ?? DEFAULT_IDLE_STOP_MINUTES)} onChange=${(e: Event) => void app.setSettings({ idleStopMinutes: Number((e.target as HTMLSelectElement).value) })}>
          ${IDLE_STOP_CHOICES.map((m) => html`<option value=${String(m)}>${m === 0 ? L('Никогда', 'Never') : L(`${m} мин`, `${m} min`)}</option>`)}
        </select><//>
    </section>
    ${sys && html`<section class="set-sec"><h4 class="set-h">${L('О приложении', 'About')}</h4>
      <ul class="set-list">
        <li><b>nullcode ${sys.appVersion}</b> · pi ${sys.piVersion} · Electron ${sys.versions.electron} · ${sys.platform} ${sys.arch}</li>
        <li>${L('Все данные приложения: ', 'All app data: ')}<code>${sys.dataDir}</code></li>
        ${(!sys.tools.fd || !sys.tools.rg) && html`<li class="warn-t">${L('Нет встроенных fd или rg: список файлов «@» и быстрый поиск недоступны (pnpm fetch-tools).', 'The bundled fd or rg is missing: the "@" file list and fast search are unavailable (pnpm fetch-tools).')}</li>`}
      </ul>
      <div class="row"><${Button} small icon=${IC.folder} onClick=${() => void call('system.revealDataFolder')}>${L('Показать папку данных', 'Show the data folder')}<//></div>
      <${UpdateRow} current=${sys.appVersion} platform=${sys.platform} />
      ${sys.gitBash.status === 'missing' && html`<${ErrorCard} error=${{ code: 'git-bash-missing', message: '', detail: { installUrl: sys.gitBash.installUrl } }} />`}
    </section>`}`;
}

type AgentState = { values: AgentSettings; defaults: AgentSettings };

export function AgentSettingsSection(): VNode {
  const app = svc('app');
  const [st, setSt] = useState<AgentState | null>(null);
  /** `title`: the field whose value was refused, as the page names it. */
  const [failed, setFailed] = useState<{ error: AppError; title?: string } | null>(null);
  const [modelsBusy, setModelsBusy] = useState(false);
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
  const num = (key: 'keepRecentTokens' | 'reserveTokens' | 'maxRetries' | 'baseDelayMs' | 'subagentDepth', id: string, label: string, rest: { hint?: string; setting?: string; step?: number; max?: number }) => {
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
  const goCount = catalog?.models.filter((m) => m.provider === OPENCODE_GO).length ?? 0;
  const defModel = app.model(settings?.defaultModel);
  // The saved default may belong to a provider without a key: shown as a disabled entry, never replaced silently.
  const offered = groups.some((g) => g.models.some((m) => m.ref === defaultRef));
  const levels: readonly ThinkingLevel[] = defModel?.effortLevels ?? THINKING_LEVELS;
  const p = st?.values;
  const shellLabel = L('Оболочка для bash', 'Shell for bash');
  const bash = app.system.value?.gitBash;
  // What pi takes for an empty setting (its `getShellConfig`).
  const defaultShell = bash?.status === 'found' ? bash.path : bash?.status === 'missing' ? '' : '/bin/bash';
  const sourceText = catalog ? (catalog.source === 'live' ? L('загружен сейчас', 'fetched now') : catalog.source === 'cache' ? L('из сохранённой копии', 'from the saved copy') : L('встроенный в pi', 'built into pi')) : '';
  return html`
    <section class="set-sec">
      <h4 class="set-h">${L('Модель', 'Model')}</h4>
      <${Field} id="def-model" label=${L('Модель по умолчанию', 'Default model')} setting="defaultModel">
        <select id="def-model" class="sel" value=${defaultRef} onChange=${(e: Event) => void app.setSettings({ defaultModel: (e.target as HTMLSelectElement).value })}>
          ${!offered && html`<option value=${defaultRef} disabled>${`${defModel?.name ?? parseModelRef(defaultRef).id} — ${L('провайдер не подключён', 'provider not connected')}`}</option>`}
          ${groups.map((g) => html`<optgroup label=${g.name}>${g.models.map((m) => html`<option value=${m.ref}>${m.name}</option>`)}</optgroup>`)}</select><//>
      <${Field} id="def-effort" label=${L('Уровень усилий по умолчанию', 'Default effort')} setting="defaultEffort">
        <select id="def-effort" class="sel" disabled=${levels.length <= 1} value=${clampLevel(levels, settings?.defaultEffort ?? 'medium')} onChange=${(e: Event) => void app.setSettings({ defaultEffort: (e.target as HTMLSelectElement).value as ThinkingLevel })}>
          ${levels.map((l) => html`<option value=${l}>${tx(EFFORT_LABEL[l])}</option>`)}</select><//>
      <div class="row"><span class="p-note">${L('Список моделей OpenCode Go: ', 'OpenCode Go model list: ')}${goCount} · ${sourceText}${catalog?.fetchedAt ? ` · ${new Date(catalog.fetchedAt).toLocaleString(locale.value)}` : ''}</span>
        <${Button} small icon=${IC.refresh} disabled=${modelsBusy} onClick=${async () => { setModelsBusy(true); const e = await app.refreshModels(); setModelsBusy(false); if (e) setFailed({ error: e }); }}>${L('Обновить', 'Refresh')}<//></div>
      ${catalog?.error && html`<div class="p-note warn">${tx(errorText(catalog.error).hint)}</div>`}
    </section>
    <${InlineError} error=${failed?.error ?? null} title=${failed?.title} />
    ${p && html`
    <section class="set-sec">
      <h4 class="set-h">${L('Сжатие контекста', 'Context compaction')}</h4>
      <${Field} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')} setting="compaction.enabled"><${Toggle} id="cmp-on" label=${L('Сжимать автоматически', 'Compact automatically')} on=${p.compactionEnabled} onChange=${(v: boolean) => void set({ compactionEnabled: v })} /><//>
      ${num('keepRecentTokens', 'cmp-keep', L('Оставлять последние, токенов', 'Keep recent, tokens'), { hint: L('Эта часть разговора остаётся дословно, остальное заменяет сводка.', 'This part stays verbatim; the rest is replaced by a summary.'), setting: 'compaction.keepRecentTokens', step: 1000 })}
      ${num('reserveTokens', 'cmp-res', L('Запас под ответ, токенов', 'Reserve for the reply, tokens'), { hint: L('Сжатие начинается, когда до конца окна остаётся меньше этого.', 'Compaction starts when less than this is left in the window.'), setting: 'compaction.reserveTokens', step: 1024 })}
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Ошибки провайдера', 'Provider errors')}</h4>
      <${Field} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')} setting="retry.enabled"><${Toggle} id="rt-on" label=${L('Повторять запрос при ошибке', 'Retry failed requests')} on=${p.retryEnabled} onChange=${(v: boolean) => void set({ retryEnabled: v })} /><//>
      ${num('maxRetries', 'rt-n', L('Число попыток', 'Attempts'), { setting: 'retry.maxRetries' })}
      ${num('baseDelayMs', 'rt-d', L('Первая пауза, мс', 'First delay, ms'), { setting: 'retry.baseDelayMs', step: 500 })}
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Окружение', 'Environment')}</h4>
      <${Field} id="sh" label=${shellLabel} hint=${L('Полный путь. Пусто — bash по умолчанию (в Windows найденный Git Bash).', 'A full path. Empty means the default bash (the detected Git Bash on Windows).')} setting="shellPath"><input id="sh" class="txt" placeholder=${defaultShell} value=${p.shellPath} onChange=${(e: Event) => void set({ shellPath: (e.target as HTMLInputElement).value }, shellLabel)} /><//>
      <${Field} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')} setting="enableSkillCommands"><${Toggle} id="sk" label=${L('Навыки как slash-команды', 'Skills as slash commands')} on=${p.skillCommands} onChange=${(v: boolean) => void set({ skillCommands: v })} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Интернет', 'Web')}</h4>
      <${Field} id="web" label=${L('Поиск и чтение страниц', 'Search and read pages')} hint=${L('Инструменты web_search и web_fetch. Запросы и адреса страниц уходят в сервис Exa (mcp.exa.ai), без ключа.', 'The web_search and web_fetch tools. Queries and page URLs go to the Exa service (mcp.exa.ai), without a key.')}><${Toggle} id="web" label=${L('Поиск и чтение страниц', 'Search and read pages')} on=${p.webTools} onChange=${(v: boolean) => void set({ webTools: v })} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Песочница', 'Sandbox')}</h4>
      <${Field} id="sb-gh" label=${L('Доступ к GitHub', 'Access to GitHub')} hint=${L('Агент в песочнице получает токен вашего входа в gh и может всё, что разрешает этот токен: читать закрытые репозитории, пушить, работать с PR.', 'A sandboxed agent gets the token of your gh login and can do all it allows: read private repositories, push, work with PRs.')}><${Toggle} id="sb-gh" label=${L('Доступ к GitHub', 'Access to GitHub')} on=${p.sandboxGithub} onChange=${(v: boolean) => void set({ sandboxGithub: v })} /><//>
    </section>
    <section class="set-sec">
      <h4 class="set-h">${L('Субагенты', 'Subagents')}</h4>
      ${num('subagentDepth', 'sa-depth', L('Глубина вложенности', 'Nesting depth'), { hint: L('0 — субагентов нет. 1 — субагенты не запускают своих. 2 и больше — столько уровней ниже основного чата.', '0: no subagents. 1: subagents cannot start their own. 2 or more: that many levels below the main chat.'), max: MAX_SUBAGENT_DEPTH })}
    </section>
    <div class="p-note">${L('Значения записываются в settings.json папки pi внутри данных приложения; изменения перезапускают процессы pi (идущий ход и работающие субагенты сначала заканчивают).', "Values are written to settings.json in the pi folder inside the app data; changes restart the pi processes (a running turn and working subagents finish first).")}</div>
    <div class="row"><${Button} onClick=${() => void reset()}>${L('Вернуть значения pi по умолчанию', 'Restore pi defaults')}<//></div>`}`;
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

