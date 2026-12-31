/**
 * Settings → Providers: the connected providers in full, then every other one pi offers as a line
 * that opens its form, all under one search. Forms are a few fields without titles; everything
 * else about an OpenAI-compatible provider's models is pi's own model config, written as JSON in
 * `SettingsEditor`.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { KEY_OWNERS, keyOwner, LLAMA_CPP, LLAMA_CPP_DEFAULT_URL, LLAMA_CPP_NAME, OPENCODE_GO, PROVIDERS, UNSUPPORTED_PROVIDERS, type AppSettings, type CatalogState, type CompatibleProvider, type FetchStatus, type ModelInfo, type ProviderKeyStatus, type SecretsStatus, type UnsupportedReason } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, locale, ruCount, T, tx, type Tx } from '../i18n.ts';
import { errorText } from '../logic/errors.ts';
import { providerHit, type ProviderHay } from '../logic/models.ts';
import { jsonProblem, jsonTokens, linePaths, modelIds, withModel, withoutModel } from '../logic/json.ts';
import { fieldHint } from '../logic/model-hints.ts';
import { Button, IC, InlineError, SearchField, StableLabel } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { settingsFocus } from './state.ts';

function applyResult(r: { catalog?: CatalogState; secrets: SecretsStatus; settings: AppSettings }): void {
  const app = svc('app');
  if (r.catalog) app.catalog.value = r.catalog;
  app.secrets.value = r.secrets;
  app.settings.value = r.settings;
}

const askRemove = (title: string, text: string, run: () => Promise<unknown>): void => {
  confirmAsk.value = { title, text, ok: L('Удалить', 'Remove'), run };
};
const askRemoveKey = (name: string, run: () => Promise<unknown>): void =>
  askRemove(L(`Удалить ключ ${name}?`, `Remove the ${name} key?`), L('Ключ сотрётся из хранилища секретов: посмотреть или вернуть его здесь будет нельзя.', 'The key is erased from the secret store: it cannot be seen or restored here.'), run);

/** Finds a provider's row in the list (`KeysSettings` brings a new one into view). */
const rowId = (provider: string): string => `prov-${provider}`;

/** The note under a connected provider: its address, models and key, or why its list failed. */
function Status({ provider, info }: { provider: string; info: FetchStatus & { baseUrl: string; skipped?: number } }): VNode {
  const app = svc('app');
  const key = app.secrets.value?.added[provider];
  const count = app.catalog.value?.models.filter((m) => m.provider === provider).length ?? 0;
  return html`<div class="p-note"><code>${info.baseUrl}</code> · ${modelCount(count)} · ${key ? html`${L('ключ', 'key')} <code class="key-mask">••••${key.last4}</code>` : L('без ключа', 'no key')}</div>
    ${info.error && html`<div class="p-note warn">${L('Список моделей не получен', 'Could not get the model list')}: ${info.error.message}</div>`}
    ${!!info.skipped && html`<div class="p-note warn">${L('Пропущено при чтении списка: ', 'Left out of the list: ')}${modelCount(info.skipped)}${L(' без пригодного id (пустой, длиннее 200 символов или с управляющими символами)', ' without a usable id (empty, longer than 200 characters or with control characters)')}</div>`}`;
}

/** A form opened from the list takes the typing at once (`autofocus` works only on page load). */
function useFocusOnMount(on: boolean | undefined) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (on) ref.current?.focus(); }, []);
  return ref;
}

/**
 * The buttons of every provider's key line, in the grid's button column. Their labels keep one
 * width in every state, so switching Show/Hide or Add/Save never moves the column.
 */
function KeyActions({ show, onShow, action, disabled, onSubmit }: { show: boolean; onShow: () => void; action: 'add' | 'save'; disabled: boolean; onSubmit: () => void }): VNode {
  const showLabels = [L('Показать', 'Show'), L('Скрыть', 'Hide')];
  const actionLabels = [L('Добавить', 'Add'), L('Сохранить', 'Save')];
  return html`<div class="kf-act">
    <${Button} small onClick=${onShow}><${StableLabel} text=${showLabels[show ? 1 : 0]!} labels=${showLabels} /><//>
    <${Button} small kind="primary" disabled=${disabled} onClick=${onSubmit}><${StableLabel} text=${actionLabels[action === 'add' ? 0 : 1]!} labels=${actionLabels} /><//>
  </div>`;
}

/** The key line of every provider's form: the key field and `KeyActions`. */
function KeyLine({ id, label, placeholder, value, onInput, onSubmit, action, disabled, autoFocus }: { id?: string; label: string; placeholder: string; value: string; onInput: (v: string) => void; onSubmit: () => void; action: 'add' | 'save'; disabled: boolean; autoFocus?: boolean }): VNode {
  const [show, setShow] = useState(false);
  const ref = useFocusOnMount(autoFocus);
  return html`<input ref=${ref} id=${id} type=${show ? 'text' : 'password'} autocomplete="off" spellcheck=${false} placeholder=${placeholder} aria-label=${label} value=${value}
      onInput=${(e: Event) => onInput((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !disabled) onSubmit(); }} />
    <${KeyActions} show=${show} onShow=${() => setShow(!show)} action=${action} disabled=${disabled} onSubmit=${onSubmit} />`;
}

/** The placeholder of an added provider's key field: empty keeps the saved key. */
function addedKeyPlaceholder(saved: SecretsStatus['added'][string] | undefined): string {
  return saved ? L(`API-ключ: оставить ••••${saved.last4}`, `API key: keep ••••${saved.last4}`) : L('API-ключ, если нужен', 'API key, if needed');
}

/** A text line of a form: the field, and an empty cell in the button column. */
function TextLine({ label, placeholder, value, onInput, onEnter, mono = true, tip, autoFocus }: { label: string; placeholder: string; value: string; onInput: (v: string) => void; onEnter: () => void; mono?: boolean; tip?: string; autoFocus?: boolean }): VNode {
  const ref = useFocusOnMount(autoFocus);
  return html`<input ref=${ref} class=${mono ? '' : 'kf-name'} spellcheck=${false} placeholder=${placeholder} aria-label=${label} data-tip=${tip} value=${value}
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

function LlamaRow({ onClose }: { onClose?: () => void }): VNode {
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
  return html`<div class="key-row" id=${rowId(LLAMA_CPP)}>
    <div class="key-top">
      <b>${LLAMA_CPP_NAME}</b>
      ${llama ? html`<span class=${llama.error ? 'st off' : 'st on'}>${llama.error ? L('нет связи', 'unreachable') : L('подключён', 'connected')}</span>` : html`<span class="st off">${L('не подключён', 'not connected')}</span>`}
      <span class="grow"></span>
      ${llama && !editing && html`<${Button} small disabled=${busy} onClick=${() => { setUrl(llama.baseUrl); setEditing(true); }}>${L('Изменить', 'Edit')}<//><${Button} small disabled=${busy} onClick=${() => askRemove(L('Удалить llama.cpp?', 'Remove llama.cpp?'), L('Адрес сервера и его ключ удалятся.', 'The server\'s address and its key are removed.'), disconnect)}>${L('Удалить', 'Remove')}<//>`}
      ${editing && saved && html`<${Button} small disabled=${busy} onClick=${() => askRemoveKey(LLAMA_CPP_NAME, async () => setError(await removeKey(LLAMA_CPP)))}>${L('Удалить ключ', 'Remove the key')}<//>`}
      ${editing && html`<${Button} small disabled=${busy} onClick=${() => setEditing(false)}>${L('Отмена', 'Cancel')}<//>`}
      ${!llama && onClose && html`<${Button} small disabled=${busy} onClick=${onClose}>${L('Отмена', 'Cancel')}<//>`}
    </div>
    ${(!llama || editing) && html`<div class="key-form">
      <${TextLine} autoFocus=${!llama} label=${L('Адрес сервера llama.cpp', 'llama.cpp server address')} placeholder=${`${L('Адрес сервера', 'Server address')}: ${LLAMA_CPP_DEFAULT_URL}`} value=${url} onInput=${setUrl} onEnter=${() => void save()} />
      <${KeyLine} label=${L('API-ключ llama.cpp', 'llama.cpp API key')} placeholder=${addedKeyPlaceholder(saved)} value=${key} onInput=${setKey} onSubmit=${() => void save()} disabled=${busy} action=${llama ? 'save' : 'add'} />
    </div>`}
    ${llama ? html`<${Status} provider=${LLAMA_CPP} info=${llama} />`
      : html`<div class="p-note">${L('Нужен llama.cpp в режиме router.', 'Needs llama.cpp in router mode.')}</div>`}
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
      <${TextLine} mono=${false} autoFocus=${!provider} label=${L('Название провайдера', 'Provider name')} placeholder=${L('Название', 'Name')} value=${name} onInput=${setName} onEnter=${() => void save()} />
      <${TextLine} label=${L('Адрес API', 'API address')} placeholder=${L('Адрес API, …/v1', 'API address, …/v1')} tip=${L('Например http://127.0.0.1:11434/v1 или https://api.venice.ai/api/v1', 'E.g. http://127.0.0.1:11434/v1 or https://api.venice.ai/api/v1')} value=${url} onInput=${setUrl} onEnter=${() => void save()} />
      <${KeyLine} label=${L('API-ключ', 'API key')} placeholder=${addedKeyPlaceholder(saved)} value=${key} onInput=${setKey} onSubmit=${() => void save()} disabled=${busy || !ready} action=${provider ? 'save' : 'add'} />
    </div>
    <${InlineError} error=${error} />`;
}

function CompatibleRow({ provider }: { provider: CompatibleProvider }): VNode {
  const app = svc('app');
  const [mode, setMode] = useState<'view' | 'edit' | 'models'>('view');
  const [error, setError] = useState<AppError | null>(null);
  const customized = Object.keys(provider.settings.models ?? {}).length;
  async function remove() {
    const r = await call('compatible.remove', { id: provider.id });
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
  }
  return html`<div class="key-row" id=${rowId(provider.id)}>
    <div class="key-top">
      <b>${provider.name}</b>
      <span class=${provider.error ? 'st off' : 'st on'}>${provider.error ? L('нет списка моделей', 'no model list') : L('подключён', 'connected')}</span>
      <span class="grow"></span>
      ${mode === 'view' && html`
        <${Button} small onClick=${() => setMode('models')}>${L('Настройки моделей', 'Model settings')}${customized > 0 ? ` · ${customized}` : ''}<//>
        <${Button} small onClick=${() => setMode('edit')}>${L('Изменить', 'Edit')}<//>
        <${Button} small onClick=${() => askRemove(L(`Удалить ${provider.name}?`, `Remove ${provider.name}?`), L('Адрес, ключ и настройки моделей этого провайдера удалятся. Это нельзя отменить.', 'This provider\'s address, key and model settings are removed. This cannot be undone.'), remove)}>${L('Удалить', 'Remove')}<//>`}
      ${mode === 'edit' && app.secrets.value?.added[provider.id] && html`<${Button} small onClick=${() => askRemoveKey(provider.name, async () => setError(await removeKey(provider.id)))}>${L('Удалить ключ', 'Remove the key')}<//>`}
      ${mode === 'edit' && html`<${Button} small onClick=${() => setMode('view')}>${L('Отмена', 'Cancel')}<//>`}
    </div>
    ${mode === 'edit' && html`<${CompatibleForm} provider=${provider} onDone=${() => setMode('view')} />`}
    ${mode === 'models' && html`<${SettingsEditor} provider=${provider} onDone=${() => setMode('view')} />`}
    <${Status} provider=${provider.id} info=${provider} />
    ${mode === 'view' && html`<div class="row"><${RefreshList} provider=${provider.id} /></div>`}
    <${InlineError} error=${error} />
  </div>`;
}

/** The form that adds one more OpenAI-compatible provider. */
function NewCompatibleRow({ onClose }: { onClose: () => void }): VNode {
  return html`<div class="key-row">
    <div class="key-top"><b>${COMPATIBLE_NAME}</b><span class="st off">${L('новый', 'new')}</span><span class="grow"></span><${Button} small onClick=${onClose}>${L('Отмена', 'Cancel')}<//></div>
    <${CompatibleForm} provider=${null} onDone=${onClose} />
    <div class="p-note">${L('Ollama, LM Studio, vLLM и другие серверы с API OpenAI.', 'Ollama, LM Studio, vLLM and other servers with OpenAI\'s API.')}</div>
  </div>`;
}

const COMPATIBLE_NAME = 'OpenAI Compatible';
const NEW_COMPATIBLE = 'new-compatible';

/** Reads one provider's model list again. Why the list could not be read is in the catalog and shown from there. */
function RefreshList({ provider }: { provider: string }): VNode {
  const app = svc('app');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const refresh = async () => {
    setBusy(true);
    const r = await call('models.refreshProvider', { provider });
    if (r.ok) app.catalog.value = r.value;
    setError(r.ok ? null : r.error);
    setBusy(false);
  };
  return html`<${Button} small icon=${IC.refresh} disabled=${busy} onClick=${() => void refresh()}>${L('Обновить список', 'Refresh the list')}<//>
    <${InlineError} error=${error} />`;
}

/** OpenCode Go's list is fetched, unlike the lists pi bundles: how many it has, and the button that reads it again. */
function GoModels(): VNode {
  const catalog = svc('app').catalog.value;
  const count = catalog?.models.filter((m) => m.provider === OPENCODE_GO).length ?? 0;
  return html`<div class="row"><span class="p-note">${L('Моделей OpenCode Go: ', 'OpenCode Go models: ')}${count}</span>
      <${RefreshList} provider=${OPENCODE_GO} /></div>
    ${catalog?.error && html`<div class="p-note warn">${tx(errorText(catalog.error).hint)}</div>`}`;
}

/** A pi provider's key: the key form while editing, its state otherwise. */
function KeyRow({ p, onClose }: { p: ProviderKeyStatus; onClose?: () => void }): VNode {
  const app = svc('app');
  const [editing, setEditing] = useState(!p.configured);
  const [val, setVal] = useState('');
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = p.configured;
  const cancel = () => {
    setVal('');
    if (!saved && onClose) onClose();
    else setEditing(false);
  };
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
    applyResult(r.value);
    setError(null);
    setVal('');
    setEditing(false);
  }
  async function remove() {
    setBusy(true);
    const r = await call('secrets.remove', { provider: p.id });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    app.secrets.value = r.value;
    setError(null);
    setEditing(false);
  }
  return html`<div class="key-row" id=${rowId(p.id)}>
    <div class="key-top">
      <b>${p.name}</b>
      ${saved ? html`<span class="st on">${L('ключ сохранён', 'key saved')}</span><code class="key-mask">••••${p.last4}</code>`
        : html`<span class="st off">${L('ключа нет', 'no key')}</span>`}
      <span class="grow"></span>
      ${saved && !editing && html`<${Button} small disabled=${busy} onClick=${() => setEditing(true)}>${L('Изменить', 'Edit')}<//><${Button} small disabled=${busy} onClick=${() => askRemoveKey(p.name, remove)}>${L('Удалить', 'Remove')}<//>`}
      ${editing && html`<${Button} small disabled=${busy} onClick=${cancel}>${L('Отмена', 'Cancel')}<//>`}
      ${!saved && !editing && html`<${Button} small kind="primary" onClick=${() => setEditing(true)}>${L('Добавить ключ', 'Add key')}<//>`}
    </div>
    ${editing && html`<div class="key-form">
      <${KeyLine} id=${'key-' + p.id} autoFocus=${!saved} label=${L('API-ключ ', 'API key ') + p.name} placeholder=${L('Вставьте API-ключ', 'Paste the API key')} value=${val} onInput=${setVal}
        onSubmit=${() => void save()} action=${saved ? 'save' : 'add'} disabled=${!val.trim() || busy} />
    </div>`}
    <${InlineError} error=${error} />
    ${saved && p.id === keyOwner(OPENCODE_GO) && html`<${GoModels} />`}
  </div>`;
}

const modelCount = (n: number): string => L(ruCount(n, 'модель', 'модели', 'моделей'), `${n} ${n === 1 ? 'model' : 'models'}`);

/** A provider not connected yet: one line that opens its form; `matches` are its models the search found. */
function PickRow({ name, note, count, matches, action, onOpen }: { name: string; note: string; count: number | null; matches: readonly ModelInfo[]; action: string; onOpen: () => void }): VNode {
  const shown = matches.slice(0, 4);
  return html`<div class="key-row prov-pick" onClick=${onOpen}>
    <div class="key-top">
      <b>${name}</b><span class="prov-n">${note}</span>
      <span class="grow"></span>
      ${!!count && html`<span class="prov-n">${modelCount(count)}</span>`}
      <${Button} small onClick=${(e: Event) => { e.stopPropagation(); onOpen(); }}>${action}<//>
    </div>
    ${shown.length > 0 && html`<div class="p-note">${L('Подходят: ', 'Matching: ')}${shown.map((m) => m.name).join(', ')}${matches.length > shown.length ? ` +${matches.length - shown.length}` : ''}</div>`}
  </div>`;
}

const UNSUPPORTED_TEXT: Record<UnsupportedReason, Tx> = {
  login: T('нужен вход по подписке', 'needs a subscription sign-in'),
  fields: T('нужны настройки помимо ключа', 'needs settings beside the key'),
  cloud: T('нужны учётные данные облака', 'needs cloud account credentials'),
  'no-chat': T('нет моделей для чата', 'has no chat models'),
};

/** The providers that use each key owner's key (OpenCode Go and Zen share one). */
const SHARING = new Map(KEY_OWNERS.map((o) => [o.id, PROVIDERS.filter((p) => keyOwner(p.id) === o.id)]));

interface Entry {
  id: string;
  name: string;
  hay: ProviderHay;
  connected: boolean;
  /** The full row (connected, or picked). */
  row: (close?: () => void) => VNode;
  /** The line it starts as while not connected; none for a provider that is always connected. */
  pick?: { note: string; count: number | null; action: string };
}

export function KeysSettings(): VNode {
  const app = svc('app');
  useEffect(() => { void app.refreshSecrets(); }, []);
  const [query, setQuery] = useState('');
  /** `undefined` until the user opens or closes a form. */
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const focus = settingsFocus.value;
  // A Connect pressed while the section is open hands its provider over again.
  useEffect(() => { if (focus) setPicked(undefined); }, [focus]);
  // A provider connected when the section opened stays in Connected while it is open, so Remove
  // never moves the row away from the pointer.
  const connectedAtOpen = useRef<Set<string> | null>(null);
  const st = app.secrets.value;
  const catalog = app.catalog.value;
  const byProvider = useMemo(() => {
    const out = new Map<string, ModelInfo[]>();
    for (const m of catalog?.models ?? []) {
      const list = out.get(m.provider);
      if (list) list.push(m);
      else out.set(m.provider, [m]);
    }
    return out;
  }, [catalog]);
  // A provider that just got connected moves up to Connected, often out of sight.
  const connectedIds = st && catalog && [...st.providers.filter((p) => p.configured), ...(catalog.llama ? [{ id: LLAMA_CPP }] : []), ...catalog.compatible].map((p) => p.id);
  const known = useRef<readonly string[] | null>(null);
  useEffect(() => {
    if (!connectedIds) return;
    const fresh = known.current && connectedIds.find((id) => !known.current!.includes(id));
    known.current = connectedIds;
    // In the middle: the search line covers the top of the list.
    if (fresh) document.getElementById(rowId(fresh))?.scrollIntoView({ block: 'center' });
  }, [connectedIds?.join()]);
  if (!st || !catalog) return html`<div class="p-note">${L('Загружаю…', 'Loading…')}</div>`;
  // Until the user picks one, the provider the dialog was opened for (a missing key) leads the list
  // with its form open; with no key at all (the first-run card), OpenCode Go does.
  const lead = picked === undefined ? focus ?? (app.hasKey.value ? null : keyOwner(OPENCODE_GO)) : null;
  const open = picked === undefined ? lead : picked;
  const modelsOf = (ids: readonly string[]) => ids.flatMap((id) => byProvider.get(id) ?? []);
  const close = () => setPicked(null);
  const entries: Entry[] = [
    ...st.providers.map((p): Entry => {
      const sharing = SHARING.get(p.id) ?? [];
      const ids = sharing.map((x) => x.id);
      return {
        id: p.id, name: p.name, connected: p.configured, hay: { names: sharing.map((x) => x.name), ids },
        row: (c) => html`<${KeyRow} key=${p.id} p=${p} onClose=${c} />`,
        pick: { note: ids.join(' · '), count: modelsOf(ids).length, action: L('Добавить ключ', 'Add key') },
      };
    }),
    {
      id: LLAMA_CPP, name: LLAMA_CPP_NAME, connected: !!catalog.llama, hay: { names: [LLAMA_CPP_NAME, 'llama-server local gguf'], ids: [LLAMA_CPP] },
      row: (c) => html`<${LlamaRow} key=${LLAMA_CPP} onClose=${c} />`,
      pick: { note: L('локальный сервер', 'local server'), count: null, action: L('Подключить', 'Connect') },
    },
    ...catalog.compatible.map((p): Entry => ({
      id: p.id, name: p.name, connected: true, hay: { names: [p.name, COMPATIBLE_NAME], ids: [p.id] },
      row: () => html`<${CompatibleRow} key=${p.id} provider=${p} />`,
    })),
  ];
  connectedAtOpen.current ??= new Set(entries.filter((e) => e.connected).map((e) => e.id));
  const connectedPart = (e: Entry) => e.connected || connectedAtOpen.current!.has(e.id);
  const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name, locale.value, { sensitivity: 'base' });
  const hits = new Map(entries.map((e) => [e.id, providerHit(e.hay, modelsOf(e.hay.ids), query)]));
  const shown = entries.filter((e) => hits.get(e.id)!.match);
  const connected = shown.filter(connectedPart).sort(byName);
  const first = (e: Entry) => Number(e.id === lead);
  const available = shown.filter((e) => !connectedPart(e)).sort((a, b) => first(b) - first(a) || byName(a, b));
  const compatibleHit = providerHit({ names: [COMPATIBLE_NAME, 'custom ollama lm studio vllm openai'], ids: [] }, [], query).match;
  const unsupported = UNSUPPORTED_PROVIDERS.filter((p) => providerHit({ names: [p.name], ids: [p.id] }, [], query).match);
  const searching = query.trim() !== '';
  const nothing = searching && shown.length === 0;
  // Enter opens the only provider the search left.
  const onEnter = () => { if (available.length === 1 && connected.length === 0) setPicked(available[0]!.id); };
  const total = entries.length + 1;
  return html`
    <section class="set-sec prov">
      ${st.weak && html`<div class="p-note warn">${L('Системного хранилища секретов нет: Electron хранит ключ почти открыто (basic_text). Установите GNOME Keyring или KWallet.', 'There is no OS secret store: Electron keeps the key almost in plain text (basic_text). Install GNOME Keyring or KWallet.')}</div>`}
      ${!st.encryptionAvailable && html`<div class="p-note warn">${tx(errorText({ code: 'encryption-unavailable', message: '' }).hint)}</div>`}
      <div class="prov-search">
        <${SearchField} id="prov-q" value=${query} onInput=${setQuery} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter') onEnter(); }}
          label=${L('Поиск провайдера', 'Search providers')} placeholder=${L('Провайдер или модель', 'Provider or model')}>
          <span class="search-h">${searching ? L(`найдено: ${connected.length + available.length}`, `${connected.length + available.length} found`) : L(`всего: ${total}`, `${total} in all`)}</span>
        <//>
      </div>
      ${connected.length > 0 && html`<h4 class="set-h prov-h">${L('Подключены', 'Connected')}</h4>`}
      ${connected.map((e) => e.row())}
      ${(available.length > 0 || compatibleHit || nothing) && html`<h4 class="set-h prov-h">${L('Добавить провайдера', 'Add a provider')}</h4>`}
      ${available.map((e) => (open === e.id || !e.pick ? e.row(close)
        : html`<${PickRow} key=${e.id} name=${e.name} note=${e.pick.note} count=${e.pick.count} matches=${hits.get(e.id)!.models} action=${e.pick.action} onOpen=${() => setPicked(e.id)} />`))}
      ${nothing && html`<div class="p-note">${L(`Провайдера «${query.trim()}» нет. Сервер с API OpenAI можно добавить вручную:`, `No provider matching "${query.trim()}". A server with OpenAI's API can be added by hand:`)}</div>`}
      ${(compatibleHit || nothing) && (open === NEW_COMPATIBLE ? html`<${NewCompatibleRow} onClose=${close} />`
        : html`<${PickRow} name=${COMPATIBLE_NAME} note=${L('Ollama, LM Studio, vLLM, Venice…', 'Ollama, LM Studio, vLLM, Venice…')} count=${null} matches=${[]} action=${L('Добавить', 'Add')} onOpen=${() => setPicked(NEW_COMPATIBLE)} />`)}
      ${searching && unsupported.length > 0 && html`<h4 class="set-h prov-h">${L('Пока недоступны', 'Not available yet')}</h4>
        <ul class="set-list">${unsupported.map((p) => html`<li><b>${p.name}</b> — ${tx(UNSUPPORTED_TEXT[p.reason])}</li>`)}</ul>`}
    </section>`;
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

/**
 * A textarea over a highlighted copy of its text: the browser edits, the copy only colors. `hints`
 * (by line) fill a column of their own on the right that scrolls with the lines, so they never
 * reach the value. `onLine` gets the line under the pointer, else the caret's.
 */
export function JsonArea({ value, saved = '', onInput, label, placeholder, hints, active, onLine }: {
  value: string; /** What closing Settings would leave. */ saved?: string; onInput: (v: string) => void; label: string; placeholder?: string;
  hints?: ReadonlyArray<string | null>; active?: number | null; onLine?: (line: number | null) => void;
}): VNode {
  const pre = useRef<HTMLPreElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const side = useRef<HTMLDivElement>(null);
  const caret = useRef<number | null>(null);
  /** The textarea's top padding and line height, read once: they come from the stylesheet. */
  const metrics = useRef<{ top: number; line: number } | null>(null);
  const tokens = useMemo(() => jsonTokens(value), [value]);
  const lineCount = value.split('\n').length;
  const sync = (e: Event) => {
    const t = e.target as HTMLTextAreaElement;
    if (pre.current) {
      pre.current.scrollTop = t.scrollTop;
      pre.current.scrollLeft = t.scrollLeft;
    }
    if (side.current) side.current.scrollTop = t.scrollTop;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || e.shiftKey) return;
    e.preventDefault();
    const t = e.target as HTMLTextAreaElement;
    const at = t.selectionStart;
    onInput(value.slice(0, at) + '  ' + value.slice(t.selectionEnd));
    requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = at + 2; });
  };
  const caretLine = (e: Event) => {
    if (!onLine) return;
    const t = e.target as HTMLTextAreaElement;
    caret.current = t.value.slice(0, t.selectionStart).split('\n').length - 1;
    onLine(caret.current);
  };
  const pointerLine = (e: MouseEvent) => {
    const t = area.current;
    if (!onLine || !t) return;
    if (!metrics.current) {
      const style = getComputedStyle(t);
      metrics.current = { top: parseFloat(style.paddingTop), line: parseFloat(style.lineHeight) };
    }
    const top = (e.currentTarget as HTMLElement).getBoundingClientRect().top;
    const line = Math.floor((e.clientY - top + t.scrollTop - metrics.current.top) / metrics.current.line);
    onLine(line >= 0 && line < lineCount ? line : caret.current);
  };
  return html`<div class=${hints ? 'json-ed hinted' : 'json-ed'} onMouseMove=${pointerLine} onMouseLeave=${() => onLine?.(caret.current)}>
    <pre ref=${pre} aria-hidden="true">${tokens.map((t) => (t.kind === 'space' ? t.text : html`<span class=${'j-' + t.kind}>${t.text}</span>`))}${'\n'}</pre>
    <textarea ref=${area} aria-label=${label} spellcheck=${false} autocomplete="off" wrap="off" data-unsaved=${value.trim() !== saved.trim()} placeholder=${placeholder ?? L('{ } — пусто: всё как сообщает сервер', '{ } — empty: everything as the server reports')} value=${value}
      onInput=${(e: Event) => { onInput((e.target as HTMLTextAreaElement).value); caretLine(e); }} onScroll=${sync} onKeyDown=${onKeyDown}
      onKeyUp=${caretLine} onClick=${caretLine} onFocus=${caretLine}></textarea>
    ${hints && html`<div class="json-hints" ref=${side} aria-hidden="true">${Array.from({ length: lineCount }, (_, i) => html`<div class=${i === active ? 'on' : ''}>${hints[i] ?? ''}</div>`)}<div class="pad"></div></div>`}
  </div>`;
}

/** pi's model config for an OpenAI-compatible provider, as JSON, with a hint beside each known field. */
function SettingsEditor({ provider, onDone }: { provider: CompatibleProvider; onDone: () => void }): VNode {
  const app = svc('app');
  const catalog = app.catalog.value;
  const listed = useMemo(() => (catalog?.models ?? []).filter((m) => m.provider === provider.id), [catalog, provider.id]);
  const listedIds = useMemo(() => new Set(listed.map((m) => m.id)), [listed]);
  const initial = Object.keys(provider.settings).length > 0 ? JSON.stringify(provider.settings, null, 2) : '';
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const { problem, paths, own } = useMemo(() => ({ problem: text.trim() ? jsonProblem(text) : null, paths: linePaths(text), own: modelIds(text) }), [text]);
  const lineHints = useMemo(() => paths.map((p) => (p ? fieldHint(p, listedIds) : null)), [paths, listedIds]);
  const activePath = line === null ? null : paths[line] ?? null;
  const activeHint = line === null ? null : lineHints[line] ?? null;
  async function save() {
    setBusy(true);
    const r = await call('compatible.settings', { id: provider.id, settings: text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {} });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    app.catalog.value = r.value;
    setError(null);
    onDone();
  }
  const toggle = (id: string) => {
    const next = own.has(id) ? withoutModel(text, id) : withModel(text, id);
    if (next !== null) setText(next);
  };
  return html`<div class="json-box">
    ${listed.length > 0 && html`<div class="json-models">
      <span class="p-note">${L('Нажмите на модель, чтобы добавить или убрать:', 'Click a model to add or remove it:')}</span>
      <div class="row">${listed.map((m) => html`<${Button} small kind=${own.has(m.id) ? 'primary' : undefined} disabled=${problem !== null} aria-pressed=${own.has(m.id)}
        data-tip=${`${L('контекст', 'context')} ${m.contextWindow} · ${L('ответ', 'reply')} ${m.maxTokens}`} onClick=${() => toggle(m.id)}>${own.has(m.id) ? '✓ ' : '+ '}${m.id}<//>`)}</div>
    </div>`}
    <${JsonArea} value=${text} saved=${initial} onInput=${setText} label=${L(`Настройки моделей ${provider.name}, JSON`, `${provider.name} model settings, JSON`)}
      hints=${lineHints.map((x) => (x ? tx(x.short) : null))} active=${line} onLine=${setLine} />
    ${problem ? html`<div class="p-note err">${L(`Строка ${problem.line}, символ ${problem.column}: `, `Line ${problem.line}, column ${problem.column}: `)}${problem.message}</div>`
      : html`<div class="json-help p-note">${activeHint && activePath
        ? html`<code>${activePath.at(-1)}</code> — ${tx(activeHint.long)}`
        : L('Формат pi (models.json): поле здесь важнее того, что сообщает сервер. Наведите на строку или поставьте на неё курсор — здесь появится, зачем менять это поле.', 'pi\'s format (models.json): a field here wins over what the server reports. Point at a line or put the caret on it to see why you would change that field.')}</div>`}
    <${InlineError} error=${error} />
    <div class="row">
      <${Button} small kind="primary" disabled=${busy || problem !== null} onClick=${() => void save()}>${busy ? L('Сохраняю…', 'Saving…') : L('Сохранить', 'Save')}<//>
      <${Button} small disabled=${busy} onClick=${onDone}>${L('Отмена', 'Cancel')}<//>
      <span class="grow"></span>
      <${Button} small disabled=${problem !== null || !text.trim()} onClick=${() => setText(JSON.stringify(JSON.parse(text), null, 2))}>${L('Форматировать', 'Format')}<//>
      <${Button} small disabled=${text.trim() !== ''} data-tip=${L('Пример для пустого редактора', 'An example for an empty editor')} onClick=${() => setText(template(listed[0]?.id ?? 'model-id'))}>${L('Шаблон', 'Template')}<//>
    </div>
  </div>`;
}
