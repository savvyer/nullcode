/**
 * Rows of the providers the user adds, in the style of the key rows (settings.ts `KeyRow`): a few
 * fields without titles. Everything else about an OpenAI-compatible provider's models is pi's own
 * model config, written as JSON in `SettingsEditor`.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useMemo, useRef, useState } from 'preact/hooks';
import { LLAMA_CPP, LLAMA_CPP_DEFAULT_URL, LLAMA_CPP_NAME, MODEL_FIELDS, type CatalogState, type CompatibleProvider, type FetchStatus, type SecretsStatus } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { jsonProblem, jsonTokens, withModel } from '../logic/json.ts';
import { InlineError, StableLabel } from './widgets.ts';

function applyResult(r: { catalog: CatalogState; secrets: SecretsStatus }): void {
  const app = svc('app');
  app.catalog.value = r.catalog;
  app.secrets.value = r.secrets;
}

/** The note under a connected provider: its address, models and key, or why its list failed. */
function Status({ provider, info }: { provider: string; info: FetchStatus & { baseUrl: string } }): VNode {
  const app = svc('app');
  const key = app.secrets.value?.added[provider];
  const count = app.catalog.value?.models.filter((m) => m.provider === provider).length ?? 0;
  return html`<div class="p-note"><code>${info.baseUrl}</code> · ${L(`моделей: ${count}`, `${count} models`)} · ${key ? html`${L('ключ', 'key')} <code class="key-mask">••••${key.last4}</code>` : L('без ключа', 'no key')}${info.fetchedAt ? ` · ${L('список получен ', 'list fetched ')}${new Date(info.fetchedAt).toLocaleString(locale.value)}` : ''}</div>
    ${info.error && html`<div class="p-note warn">${L('Список моделей не получен', 'Could not get the model list')}: ${info.error.message}</div>`}`;
}

/**
 * The buttons of every provider's key line, in the grid's button column. Their labels keep one
 * width in every state, so switching Show/Hide or Add/Save never moves the column.
 */
function KeyActions({ show, onShow, action, disabled, onSubmit }: { show: boolean; onShow: () => void; action: 'add' | 'save'; disabled: boolean; onSubmit: () => void }): VNode {
  const showLabels = [L('Показать', 'Show'), L('Скрыть', 'Hide')];
  const actionLabels = [L('Добавить', 'Add'), L('Сохранить', 'Save')];
  return html`<div class="kf-act">
    <button class="btn sm" onClick=${onShow}><${StableLabel} text=${showLabels[show ? 1 : 0]!} labels=${showLabels} /></button>
    <button class="btn sm primary" disabled=${disabled} onClick=${onSubmit}><${StableLabel} text=${actionLabels[action === 'add' ? 0 : 1]!} labels=${actionLabels} /></button>
  </div>`;
}

/** The key line of every provider's form: the key field and `KeyActions`. */
export function KeyLine({ id, label, placeholder, value, onInput, onSubmit, action, disabled }: { id?: string; label: string; placeholder: string; value: string; onInput: (v: string) => void; onSubmit: () => void; action: 'add' | 'save'; disabled: boolean }): VNode {
  const [show, setShow] = useState(false);
  return html`<input id=${id} type=${show ? 'text' : 'password'} autocomplete="off" spellcheck=${false} placeholder=${placeholder} aria-label=${label} value=${value}
      onInput=${(e: Event) => onInput((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !disabled) onSubmit(); }} />
    <${KeyActions} show=${show} onShow=${() => setShow(!show)} action=${action} disabled=${disabled} onSubmit=${onSubmit} />`;
}

/** The placeholder of an added provider's key field: empty keeps the saved key. */
function addedKeyPlaceholder(saved: SecretsStatus['added'][string] | undefined): string {
  return saved ? L(`API-ключ: оставить ••••${saved.last4}`, `API key: keep ••••${saved.last4}`) : L('API-ключ, если нужен', 'API key, if needed');
}

/** A text line of a form: the field, and an empty cell in the button column. */
function TextLine({ label, placeholder, value, onInput, onEnter, mono = true, title }: { label: string; placeholder: string; value: string; onInput: (v: string) => void; onEnter: () => void; mono?: boolean; title?: string }): VNode {
  return html`<input class=${mono ? '' : 'kf-name'} spellcheck=${false} placeholder=${placeholder} aria-label=${label} title=${title} value=${value}
      onInput=${(e: Event) => onInput((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter') onEnter(); }} />
    <div class="kf-act"></div>`;
}

/** @returns Why the key was not removed, or null. */
async function removeKey(provider: string): Promise<AppError | null> {
  const r = await call('secrets.remove', { provider });
  if (!r.ok) return r.error;
  svc('app').secrets.value = r.value;
  return null;
}

export function LlamaRow(): VNode {
  const app = svc('app');
  const llama = app.catalog.value?.llama ?? null;
  const saved = app.secrets.value?.added[LLAMA_CPP];
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  async function save() {
    setBusy(true);
    const r = await call('llama.save', { baseUrl: url.trim() || llama?.baseUrl || LLAMA_CPP_DEFAULT_URL, ...(key.trim() ? { key: key.trim() } : {}) });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setError(null);
    setKey('');
    setEditing(false);
  }
  async function disconnect() {
    setBusy(true);
    const r = await call('llama.remove');
    setBusy(false);
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setUrl('');
    setError(null);
  }
  return html`<div class="key-row">
    <div class="key-top">
      <b>${LLAMA_CPP_NAME}</b>
      ${llama ? html`<span class=${llama.error ? 'st off' : 'st on'}>${llama.error ? L('нет связи', 'unreachable') : L('подключён', 'connected')}</span>` : html`<span class="st off">${L('не подключён', 'not connected')}</span>`}
      <span class="grow"></span>
      ${llama && !editing && html`<button class="btn sm" disabled=${busy} onClick=${() => { setUrl(llama.baseUrl); setEditing(true); }}>${L('Изменить', 'Edit')}</button><button class="btn sm" disabled=${busy} onClick=${() => void disconnect()}>${L('Удалить', 'Remove')}</button>`}
      ${editing && saved && html`<button class="btn sm" disabled=${busy} onClick=${async () => setError(await removeKey(LLAMA_CPP))}>${L('Удалить ключ', 'Remove the key')}</button>`}
      ${editing && html`<button class="btn sm" disabled=${busy} onClick=${() => setEditing(false)}>${L('Отмена', 'Cancel')}</button>`}
    </div>
    ${(!llama || editing) && html`<div class="key-form">
      <${TextLine} label=${L('Адрес сервера llama.cpp', 'llama.cpp server address')} placeholder=${`${L('Адрес сервера', 'Server address')}: ${LLAMA_CPP_DEFAULT_URL}`} value=${url} onInput=${setUrl} onEnter=${() => void save()} />
      <${KeyLine} label=${L('API-ключ llama.cpp', 'llama.cpp API key')} placeholder=${addedKeyPlaceholder(saved)} value=${key} onInput=${setKey} onSubmit=${() => void save()} disabled=${busy} action=${llama ? 'save' : 'add'} />
    </div>`}
    ${llama ? html`<${Status} provider=${LLAMA_CPP} info=${llama} />`
      : html`<div class="p-note">${L('Сервер llama.cpp в режиме router. Модели и их контекст он сообщает сам.', 'A llama.cpp server in router mode. It reports its models and their context itself.')}</div>`}
    <${InlineError} error=${error} />
  </div>`;
}

/** Name, address and key of an OpenAI-compatible provider: a new one (`provider` null) or a saved one. */
function CompatibleForm({ provider, onDone }: { provider: CompatibleProvider | null; onDone: () => void }): VNode {
  const app = svc('app');
  const saved = provider ? app.secrets.value?.added[provider.id] : undefined;
  const [name, setName] = useState(provider?.name ?? '');
  const [url, setUrl] = useState(provider?.baseUrl ?? '');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const ready = name.trim() !== '' && url.trim() !== '';
  async function save() {
    if (!ready) return;
    setBusy(true);
    const r = await call('compatible.save', { ...(provider ? { id: provider.id } : {}), name, baseUrl: url, ...(key.trim() ? { key: key.trim() } : {}) });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setError(null);
    setKey('');
    if (!provider) {
      setName('');
      setUrl('');
    }
    onDone();
  }
  return html`<div class="key-form">
      <${TextLine} mono=${false} label=${L('Название провайдера', 'Provider name')} placeholder=${L('Название', 'Name')} value=${name} onInput=${setName} onEnter=${() => void save()} />
      <${TextLine} label=${L('Адрес API', 'API address')} placeholder=${L('Адрес API, …/v1', 'API address, …/v1')} title=${L('Например http://127.0.0.1:11434/v1 или https://api.venice.ai/api/v1', 'E.g. http://127.0.0.1:11434/v1 or https://api.venice.ai/api/v1')} value=${url} onInput=${setUrl} onEnter=${() => void save()} />
      <${KeyLine} label=${L('API-ключ', 'API key')} placeholder=${addedKeyPlaceholder(saved)} value=${key} onInput=${setKey} onSubmit=${() => void save()} disabled=${busy || !ready} action=${provider ? 'save' : 'add'} />
    </div>
    <${InlineError} error=${error} />`;
}

export function CompatibleRow({ provider }: { provider: CompatibleProvider }): VNode {
  const app = svc('app');
  const [mode, setMode] = useState<'view' | 'edit' | 'models'>('view');
  const [error, setError] = useState<AppError | null>(null);
  const customized = Object.keys(provider.settings.models ?? {}).length;
  async function remove() {
    const r = await call('compatible.remove', { id: provider.id });
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
  }
  return html`<div class="key-row">
    <div class="key-top">
      <b>${provider.name}</b>
      <span class=${provider.error ? 'st off' : 'st on'}>${provider.error ? L('нет списка моделей', 'no model list') : L('подключён', 'connected')}</span>
      <span class="grow"></span>
      ${mode === 'view' && html`
        <button class="btn sm" onClick=${() => setMode('models')}>${L('Настройки моделей', 'Model settings')}${customized > 0 ? ` · ${customized}` : ''}</button>
        <button class="btn sm" onClick=${() => setMode('edit')}>${L('Изменить', 'Edit')}</button>
        <button class="btn sm" onClick=${() => void remove()}>${L('Удалить', 'Remove')}</button>`}
      ${mode === 'edit' && app.secrets.value?.added[provider.id] && html`<button class="btn sm" onClick=${async () => setError(await removeKey(provider.id))}>${L('Удалить ключ', 'Remove the key')}</button>`}
      ${mode === 'edit' && html`<button class="btn sm" onClick=${() => setMode('view')}>${L('Отмена', 'Cancel')}</button>`}
    </div>
    ${mode === 'edit' && html`<${CompatibleForm} provider=${provider} onDone=${() => setMode('view')} />`}
    ${mode === 'models' && html`<${SettingsEditor} provider=${provider} onDone=${() => setMode('view')} />`}
    <${Status} provider=${provider.id} info=${provider} />
    <${InlineError} error=${error} />
  </div>`;
}

/** Always the last row: it adds one more OpenAI-compatible provider. */
export function NewCompatibleRow(): VNode {
  return html`<div class="key-row">
    <div class="key-top"><b>OpenAI Compatible</b><span class="st off">${L('новый', 'new')}</span></div>
    <${CompatibleForm} provider=${null} onDone=${() => undefined} />
    <div class="p-note">${L('Любой сервер с API OpenAI: Ollama, LM Studio, vLLM, Venice, RunPod… Можно добавить сколько угодно; тонкие настройки моделей — после добавления.', 'Any server with OpenAI\'s API: Ollama, LM Studio, vLLM, Venice, RunPod… Add as many as you like; fine-tune the models once added.')}</div>
  </div>`;
}

/** What `SettingsEditor` offers to start from, with a real model id of the provider where it has one. */
function template(modelId: string): string {
  return JSON.stringify({
    compat: { maxTokensField: 'max_tokens' },
    models: {
      [modelId]: {
        contextWindow: 131072,
        maxTokens: 16384,
        reasoning: true,
        thinkingLevelMap: { off: 'none', low: 'low', medium: 'medium', high: 'high' },
        input: ['text', 'image'],
        compat: { thinkingFormat: 'openai' },
      },
    },
  }, null, 2);
}

const FIELD_HELP: Record<(typeof MODEL_FIELDS)[number], readonly [string, string]> = {
  name: ['название в списке моделей', 'the name in the model list'],
  contextWindow: ['окно контекста, токенов', 'context window, tokens'],
  maxTokens: ['предел длины ответа, токенов', 'reply length limit, tokens'],
  reasoning: ['модель думает: true или false', 'the model thinks: true or false'],
  thinkingLevelMap: ['уровень pi → значение для сервера; null скрывает уровень (off, minimal, low, medium, high, xhigh, max)', 'pi level → the value sent to the server; null hides the level (off, minimal, low, medium, high, xhigh, max)'],
  input: ['["text"] или ["text", "image"]', '["text"] or ["text", "image"]'],
  compat: ['флаги совместимости: thinkingFormat, maxTokensField, supportsReasoningEffort…', 'compatibility flags: thinkingFormat, maxTokensField, supportsReasoningEffort…'],
  samplingParams: ['поля в каждый запрос: temperature, top_p…', 'fields added to every request: temperature, top_p…'],
  inputLimits: ['пределы картинок и размера запроса', 'image and request size limits'],
  promptCache: ['время жизни кэша промпта, секунд', 'prompt cache lifetime, seconds'],
  cost: ['цены за миллион токенов: input, output, cacheRead, cacheWrite', 'prices per million tokens: input, output, cacheRead, cacheWrite'],
};

/** A textarea over a highlighted copy of its text: the browser edits, the copy only colors. */
export function JsonArea({ value, onInput, label, placeholder }: { value: string; onInput: (v: string) => void; label: string; placeholder?: string }): VNode {
  const pre = useRef<HTMLPreElement>(null);
  const tokens = useMemo(() => jsonTokens(value), [value]);
  const sync = (e: Event) => {
    const t = e.target as HTMLTextAreaElement;
    if (pre.current) {
      pre.current.scrollTop = t.scrollTop;
      pre.current.scrollLeft = t.scrollLeft;
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || e.shiftKey) return;
    e.preventDefault();
    const t = e.target as HTMLTextAreaElement;
    const at = t.selectionStart;
    onInput(value.slice(0, at) + '  ' + value.slice(t.selectionEnd));
    requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = at + 2; });
  };
  return html`<div class="json-ed">
    <pre ref=${pre} aria-hidden="true">${tokens.map((t) => (t.kind === 'space' ? t.text : html`<span class=${'j-' + t.kind}>${t.text}</span>`))}${'\n'}</pre>
    <textarea aria-label=${label} spellcheck=${false} autocomplete="off" wrap="off" placeholder=${placeholder ?? L('{ } — пусто: всё как сообщает сервер', '{ } — empty: everything as the server reports')} value=${value}
      onInput=${(e: Event) => onInput((e.target as HTMLTextAreaElement).value)} onScroll=${sync} onKeyDown=${onKeyDown}></textarea>
  </div>`;
}

/** pi's model config for an OpenAI-compatible provider, as JSON, with a template and a field guide. */
function SettingsEditor({ provider, onDone }: { provider: CompatibleProvider; onDone: () => void }): VNode {
  const app = svc('app');
  const listed = (app.catalog.value?.models ?? []).filter((m) => m.provider === provider.id);
  const initial = Object.keys(provider.settings).length > 0 ? JSON.stringify(provider.settings, null, 2) : '';
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [help, setHelp] = useState(initial === '');
  const problem = text.trim() ? jsonProblem(text) : null;
  const own = provider.settings.models ?? {};
  async function save() {
    setBusy(true);
    const r = await call('compatible.settings', { id: provider.id, settings: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {} });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    app.catalog.value = r.value;
    setError(null);
    onDone();
  }
  const add = (id: string) => {
    const next = withModel(text, id);
    if (next !== null) setText(next);
  };
  return html`<div class="json-box">
    <div class="p-note">${L('Настройки моделей в формате pi (models.json). Поле здесь важнее того, что сообщает сервер; модель, которой нет в его списке, добавляется.', 'Model settings in pi\'s format (models.json). A field here wins over what the server reports; a model missing from its list is added.')}</div>
    <${JsonArea} value=${text} onInput=${setText} label=${L(`Настройки моделей ${provider.name}, JSON`, `${provider.name} model settings, JSON`)} />
    ${problem && html`<div class="p-note err">${L(`Строка ${problem.line}, символ ${problem.column}: `, `Line ${problem.line}, column ${problem.column}: `)}${problem.message}</div>`}
    <${InlineError} error=${error} />
    <div class="row">
      <button class="btn sm primary" disabled=${busy || problem !== null} onClick=${() => void save()}>${busy ? L('Сохраняю…', 'Saving…') : L('Сохранить', 'Save')}</button>
      <button class="btn sm" disabled=${busy} onClick=${onDone}>${L('Отмена', 'Cancel')}</button>
      <span class="grow"></span>
      <button class="btn sm" disabled=${problem !== null || !text.trim()} onClick=${() => setText(JSON.stringify(JSON.parse(text), null, 2))}>${L('Форматировать', 'Format')}</button>
      <button class="btn sm" disabled=${text.trim() !== ''} title=${L('Пример для пустого редактора', 'An example for an empty editor')} onClick=${() => setText(template(listed[0]?.id ?? 'model-id'))}>${L('Шаблон', 'Template')}</button>
      <button class="btn sm" aria-expanded=${help} onClick=${() => setHelp(!help)}>${L('Справка', 'Help')}</button>
    </div>
    ${help && html`<div class="json-help">
      <div class="p-note"><code>compat</code> — ${L('флаги для всех моделей; ', 'flags for every model; ')}<code>models</code> — ${L('настройки по id модели:', 'settings by model id:')}</div>
      <ul class="set-list">${MODEL_FIELDS.map((f) => html`<li><code>${f}</code> — ${L(...FIELD_HELP[f])}</li>`)}</ul>
      <div class="p-note">${L('Адрес, ключ и API задаёт приложение. Что не задано и не сообщено сервером, pi берёт по умолчанию: контекст 128 000, ответ 16 384, без размышлений.', 'The app sets the address, key and API. What neither this nor the server sets takes pi\'s defaults: 128,000 context, 16,384 reply, no thinking.')}</div>
    </div>`}
    ${listed.length > 0 && html`<details class="json-models">
      <summary>${L(`Модели сервера (${listed.length}) — нажмите, чтобы добавить в настройки`, `Server models (${listed.length}) — click to add to the settings`)}</summary>
      <div class="row">${listed.map((m) => html`<button class=${'btn sm' + (own[m.id] ? ' primary' : '')} disabled=${problem !== null} title=${`${L('контекст', 'context')} ${m.contextWindow} · ${L('ответ', 'reply')} ${m.maxTokens}`} onClick=${() => add(m.id)}>${m.id}</button>`)}</div>
    </details>`}
  </div>`;
}
