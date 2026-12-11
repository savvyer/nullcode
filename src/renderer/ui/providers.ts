import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { LLAMA_CPP, LLAMA_CPP_DEFAULT_URL, MODEL_EXTRA_FIELDS, type CatalogState, type CompatibleProvider, type FetchStatus, type ModelInfo, type ModelSettings, type SecretsStatus } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { errorText } from '../logic/errors.ts';
import { EFFORT_LABEL } from './items.ts';
import { Field, Seg } from './widgets.ts';

function Err({ error }: { error: AppError | null }): VNode | null {
  if (!error) return null;
  return html`<div class="p-note err">${tx(errorText(error).title)}${error.message ? `: ${error.message}` : ''}</div>`;
}

/** The model count and when the list was fetched, or why it was not. */
function ListStatus({ provider, status }: { provider: string; status: FetchStatus }): VNode {
  const catalog = svc('app').catalog.value;
  const count = catalog?.models.filter((m) => m.provider === provider).length ?? 0;
  return html`<div class="p-note">${L('Моделей: ', 'Models: ')}${count}${status.fetchedAt ? ` · ${L('список получен ', 'list fetched ')}${new Date(status.fetchedAt).toLocaleString(locale.value)}` : ''}</div>
    ${status.error && html`<div class="p-note warn">${L('Список моделей не получен', 'Could not get the model list')}: ${status.error.message}</div>`}`;
}

/** Key field of an added provider: optional, kept unless replaced or removed. */
function KeyField({ id, saved, value, onChange, remove, onRemove }: { id: string; saved: SecretsStatus['added'][string] | undefined; value: string; onChange: (v: string) => void; remove: boolean; onRemove: (v: boolean) => void }): VNode {
  return html`<${Field} id=${id} label=${L('API-ключ', 'API key')} hint=${saved && !remove ? L(`Сохранён ••••${saved.last4}. Новый ключ заменит его.`, `Saved ••••${saved.last4}. A new key replaces it.`) : L('Необязательно: нужен, только если сервер его требует.', 'Optional: only if the server asks for one.')}>
    <input id=${id} class="txt" type="password" autocomplete="off" spellcheck=${false} placeholder=${saved && !remove ? '••••' + saved.last4 : L('без ключа', 'no key')} value=${value} onInput=${(e: Event) => onChange((e.target as HTMLInputElement).value)} />
    ${saved && html`<button class="btn sm" onClick=${() => onRemove(!remove)}>${remove ? L('Оставить ключ', 'Keep the key') : L('Удалить ключ', 'Remove the key')}</button>`}<//>`;
}

function applyResult(r: { catalog: CatalogState; secrets: SecretsStatus }): void {
  const app = svc('app');
  app.catalog.value = r.catalog;
  app.secrets.value = r.secrets;
}

export function LlamaCard(): VNode {
  const app = svc('app');
  const llama = app.catalog.value?.llama ?? null;
  const saved = app.secrets.value?.added[LLAMA_CPP];
  const [url, setUrl] = useState(llama?.baseUrl ?? '');
  const [key, setKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  async function save() {
    setBusy(true);
    const r = await call('llama.save', { baseUrl: url.trim() || LLAMA_CPP_DEFAULT_URL, ...(key.trim() ? { key: key.trim() } : {}), ...(removeKey ? { removeKey: true } : {}) });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setUrl(r.value.catalog.llama?.baseUrl ?? '');
    setKey('');
    setRemoveKey(false);
    setError(null);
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
    <div class="key-top"><b>llama.cpp</b>${llama ? html`<span class="st on">${L('подключён', 'connected')}</span>` : html`<span class="st off">${L('не подключён', 'not connected')}</span>`}</div>
    <div class="p-note">${L('Сервер или роутер llama.cpp (llama serve, llama-server). Модели, их контекст и поддержку картинок он сообщает сам; думать ли модели, решают его настройки.', 'A llama.cpp server or router (llama serve, llama-server). It reports its models, their context and image support itself; its own settings decide whether a model thinks.')}</div>
    <${Field} id="llama-url" label=${L('Адрес сервера', 'Server address')}>
      <input id="llama-url" class="txt" spellcheck=${false} placeholder=${LLAMA_CPP_DEFAULT_URL} value=${url} onInput=${(e: Event) => setUrl((e.target as HTMLInputElement).value)} /><//>
    <${KeyField} id="llama-key" saved=${saved} value=${key} onChange=${setKey} remove=${removeKey} onRemove=${setRemoveKey} />
    <div class="row">
      <button class="btn sm primary" disabled=${busy} onClick=${() => void save()}>${busy ? L('Подключаю…', 'Connecting…') : llama ? L('Сохранить и обновить список', 'Save and refresh the list') : L('Подключить', 'Connect')}</button>
      ${llama && html`<button class="btn sm" disabled=${busy} onClick=${() => void disconnect()}>${L('Отключить', 'Disconnect')}</button>`}
    </div>
    ${llama && html`<${ListStatus} provider=${LLAMA_CPP} status=${llama} />`}
    <${Err} error=${error} />
  </div>`;
}

type Tri = 'auto' | 'on' | 'off';
interface ModelDraft { contextWindow: string; maxTokens: string; reasoning: Tri; levels: ThinkingLevel[] | null; image: Tri; extra: string }

const tri = (v: boolean | undefined): Tri => (v === undefined ? 'auto' : v ? 'on' : 'off');
const fromTri = (v: Tri): boolean | undefined => (v === 'auto' ? undefined : v === 'on');

function toDraft(s: ModelSettings | undefined): ModelDraft {
  return {
    contextWindow: s?.contextWindow ? String(s.contextWindow) : '',
    maxTokens: s?.maxTokens ? String(s.maxTokens) : '',
    reasoning: tri(s?.reasoning),
    levels: s?.levels ?? null,
    image: tri(s?.image),
    extra: s?.extra ? JSON.stringify(s.extra, null, 2) : '',
  };
}

/** @returns The settings, or the reason they are not valid. */
function fromDraft(id: string, d: ModelDraft): ModelSettings | string {
  const out: ModelSettings = {};
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    const text = d[key].trim();
    if (!text) continue;
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < 1) return L(`${id}: ${key} — целое число токенов`, `${id}: ${key} must be a whole number of tokens`);
    out[key] = n;
  }
  const reasoning = fromTri(d.reasoning);
  if (reasoning !== undefined) out.reasoning = reasoning;
  if (d.levels) out.levels = d.levels;
  const image = fromTri(d.image);
  if (image !== undefined) out.image = image;
  if (d.extra.trim()) {
    try {
      const extra = JSON.parse(d.extra) as unknown;
      if (typeof extra !== 'object' || extra === null || Array.isArray(extra)) return L(`${id}: дополнительные настройки — JSON-объект`, `${id}: the extra settings must be a JSON object`);
      out.extra = extra as Record<string, unknown>;
    } catch (e) {
      return `${id}: ${(e as Error).message}`;
    }
  }
  return out;
}

const TRI_OPTIONS = (): ReadonlyArray<readonly [Tri, string]> => [['auto', L('как сообщает сервер', 'as the server says')], ['on', L('да', 'yes')], ['off', L('нет', 'no')]];

function ModelEditor({ id, info, draft, onChange }: { id: string; info: ModelInfo | undefined; draft: ModelDraft; onChange: (d: ModelDraft) => void }): VNode {
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<ModelDraft>) => onChange({ ...draft, ...patch });
  const changed = JSON.stringify(draft) !== JSON.stringify(toDraft(undefined));
  const thinks = draft.reasoning === 'on' || (draft.reasoning === 'auto' && info?.reasoning === true);
  const levels = draft.levels ?? (info?.reasoning ? info.effortLevels : null);
  const fid = (name: string) => `m-${name}-${id.replace(/[^A-Za-z0-9]/g, '_')}`;
  return html`<div class="key-row">
    <div class="key-top">
      <code>${id}</code>
      ${info && html`<span class="p-note">${L('контекст ', 'context ')}${info.contextWindow.toLocaleString(locale.value)} · ${L('ответ до ', 'reply up to ')}${info.maxTokens.toLocaleString(locale.value)}${info.reasoning ? L(' · думает', ' · thinks') : ''}${info.input.includes('image') ? L(' · картинки', ' · images') : ''}</span>`}
      ${changed && html`<span class="st on">${L('настроена', 'customized')}</span>`}
      <span class="grow"></span>
      <button class="btn sm" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? L('Свернуть', 'Collapse') : L('Настроить', 'Customize')}</button>
    </div>
    ${open && html`
      <${Field} id=${fid('ctx')} label=${L('Контекст, токенов', 'Context, tokens')} hint=${L('Пусто — как сообщает сервер, иначе 128 000.', 'Empty: as the server says, else 128,000.')}>
        <input id=${fid('ctx')} class="num" inputmode="numeric" placeholder=${String(info?.contextWindow ?? '')} value=${draft.contextWindow} onInput=${(e: Event) => set({ contextWindow: (e.target as HTMLInputElement).value })} /><//>
      <${Field} id=${fid('max')} label=${L('Длина ответа, токенов', 'Reply length, tokens')} setting="maxTokens" hint=${L('Пусто — как сообщает сервер, иначе 16 384.', 'Empty: as the server says, else 16,384.')}>
        <input id=${fid('max')} class="num" inputmode="numeric" placeholder=${String(info?.maxTokens ?? '')} value=${draft.maxTokens} onInput=${(e: Event) => set({ maxTokens: (e.target as HTMLInputElement).value })} /><//>
      <${Field} id=${fid('think')} label=${L('Думает (reasoning)', 'Thinks (reasoning)')} setting="reasoning"><${Seg} label=${L('Думает', 'Thinks')} value=${draft.reasoning} options=${TRI_OPTIONS()} onChange=${(v: Tri) => set({ reasoning: v })} /><//>
      ${thinks && html`<${Field} wide id=${fid('lv')} label=${L('Уровни усилий', 'Effort levels')} setting="thinkingLevelMap" hint=${L('Уровни, которые модель принимает; их имена уходят в запрос. Ничего не отмечено — уровни pi по умолчанию.', 'The levels the model accepts; their names go into the request. None checked: pi\'s default levels.')}>
        <div class="row">${THINKING_LEVELS.map((l) => html`<label class="chk"><input type="checkbox" checked=${draft.levels?.includes(l) ?? false} onChange=${(e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          const next = THINKING_LEVELS.filter((x) => (x === l ? on : (draft.levels ?? []).includes(x)));
          set({ levels: next.length ? next : null });
        }} />${tx(EFFORT_LABEL[l])}</label>`)}</div>
        ${!draft.levels && levels && html`<small class="p-note">${L('Сейчас: ', 'Now: ')}${levels.map((l) => tx(EFFORT_LABEL[l])).join(', ')}</small>`}<//>`}
      <${Field} id=${fid('img')} label=${L('Понимает картинки', 'Reads images')} setting="input"><${Seg} label=${L('Картинки', 'Images')} value=${draft.image} options=${TRI_OPTIONS()} onChange=${(v: Tri) => set({ image: v })} /><//>
      <${Field} wide id=${fid('extra')} label=${L('Дополнительно (JSON)', 'More (JSON)')} hint=${L(`Поля конфигурации модели pi: ${MODEL_EXTRA_FIELDS.join(', ')}. Например {"compat": {"thinkingFormat": "qwen"}}.`, `Fields of pi's model config: ${MODEL_EXTRA_FIELDS.join(', ')}. E.g. {"compat": {"thinkingFormat": "qwen"}}.`)}>
        <textarea id=${fid('extra')} class="txt area" rows="3" spellcheck=${false} value=${draft.extra} onInput=${(e: Event) => set({ extra: (e.target as HTMLTextAreaElement).value })}></textarea><//>`}
  </div>`;
}

/** Adds (`provider` null) or edits an OpenAI-compatible provider. */
/** `onDone(id)`: close, or with an id switch to editing that (just added) provider. */
function CompatibleEditor({ provider, onDone }: { provider: CompatibleProvider | null; onDone: (next?: string) => void }): VNode {
  const app = svc('app');
  const catalog = app.catalog.value;
  const saved = provider ? app.secrets.value?.added[provider.id] : undefined;
  const [name, setName] = useState(provider?.name ?? '');
  const [url, setUrl] = useState(provider?.baseUrl ?? '');
  const [key, setKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [typed, setTyped] = useState(provider?.models.join('\n') ?? '');
  const [compat, setCompat] = useState(provider && Object.keys(provider.compat).length > 0 ? JSON.stringify(provider.compat, null, 2) : '');
  const [drafts, setDrafts] = useState<Record<string, ModelDraft>>(() => Object.fromEntries(Object.entries(provider?.settings ?? {}).map(([id, s]) => [id, toDraft(s)])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const listed = provider ? (catalog?.models ?? []).filter((m) => m.provider === provider.id) : [];
  const typedIds = typed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  const ids = [...new Set([...listed.map((m) => m.id), ...typedIds])];
  const fail = (message: string) => setError({ code: 'invalid-argument', message });
  async function save() {
    let compatValue: Record<string, unknown> = {};
    if (compat.trim()) {
      try {
        compatValue = JSON.parse(compat) as Record<string, unknown>;
      } catch (e) {
        return fail(`compat: ${(e as Error).message}`);
      }
      if (typeof compatValue !== 'object' || compatValue === null || Array.isArray(compatValue)) return fail(L('compat — JSON-объект', 'compat must be a JSON object'));
    }
    const settings: Record<string, ModelSettings> = {};
    for (const [id, d] of Object.entries(drafts)) {
      const s = fromDraft(id, d);
      if (typeof s === 'string') return fail(s);
      if (Object.keys(s).length > 0) settings[id] = s;
    }
    setBusy(true);
    const r = await call('compatible.save', {
      ...(provider ? { id: provider.id } : {}),
      name, baseUrl: url, models: typedIds, settings, compat: compatValue,
      ...(key.trim() ? { key: key.trim() } : {}), ...(removeKey ? { removeKey: true } : {}),
    });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setError(null);
    // A new provider stays open as itself: its now listed models are what the user may customize next.
    onDone(provider ? undefined : r.value.id);
  }
  const fid = provider?.id ?? 'new';
  return html`<div class="key-row">
    <div class="key-top"><b>${provider ? provider.name : L('Новый OpenAI-совместимый провайдер', 'New OpenAI-compatible provider')}</b></div>
    <${Field} id=${`cp-name-${fid}`} label=${L('Название', 'Name')}><input id=${`cp-name-${fid}`} class="txt" placeholder="Venice" value=${name} onInput=${(e: Event) => setName((e.target as HTMLInputElement).value)} /><//>
    <${Field} id=${`cp-url-${fid}`} label=${L('Адрес API', 'API address')} hint=${L('Корень API, обычно с /v1: http://127.0.0.1:11434/v1, https://api.venice.ai/api/v1.', 'The API root, usually with /v1: http://127.0.0.1:11434/v1, https://api.venice.ai/api/v1.')}>
      <input id=${`cp-url-${fid}`} class="txt" spellcheck=${false} placeholder="http://127.0.0.1:8080/v1" value=${url} onInput=${(e: Event) => setUrl((e.target as HTMLInputElement).value)} /><//>
    <${KeyField} id=${`cp-key-${fid}`} saved=${saved} value=${key} onChange=${setKey} remove=${removeKey} onRemove=${setRemoveKey} />
    <${Field} wide id=${`cp-models-${fid}`} label=${L('Модели вручную', 'Models by hand')} hint=${L('Id через пробел или с новой строки; к тем, что сервер отдаёт на /models. Нужны, если сервер список не отдаёт.', 'Ids separated by spaces or lines, besides the ones the server lists at /models. Needed when the server has no list.')}>
      <textarea id=${`cp-models-${fid}`} class="txt area" rows="2" spellcheck=${false} value=${typed} onInput=${(e: Event) => setTyped((e.target as HTMLTextAreaElement).value)}></textarea><//>
    <${Field} wide id=${`cp-compat-${fid}`} label=${L('compat для всех моделей (JSON)', 'compat for every model (JSON)')} setting="compat" hint=${L('Флаги совместимости pi (models.json), например {"thinkingFormat": "openai", "maxTokensField": "max_tokens"}. Пусто — pi определяет по адресу.', 'pi\'s compatibility flags (models.json), e.g. {"thinkingFormat": "openai", "maxTokensField": "max_tokens"}. Empty: pi detects them from the address.')}>
      <textarea id=${`cp-compat-${fid}`} class="txt area" rows="2" spellcheck=${false} value=${compat} onInput=${(e: Event) => setCompat((e.target as HTMLTextAreaElement).value)}></textarea><//>
    ${ids.length > 0 && html`<div class="p-note">${L('Настройки моделей: пустые поля берутся из списка сервера.', 'Model settings: empty fields come from the server\'s list.')}</div>
      ${ids.map((id) => html`<${ModelEditor} key=${id} id=${id} info=${listed.find((m) => m.id === id)} draft=${drafts[id] ?? toDraft(undefined)} onChange=${(d: ModelDraft) => setDrafts({ ...drafts, [id]: d })} />`)}`}
    <div class="row">
      <button class="btn sm primary" disabled=${busy || !name.trim() || !url.trim()} onClick=${() => void save()}>${busy ? L('Сохраняю…', 'Saving…') : provider ? L('Сохранить и обновить список', 'Save and refresh the list') : L('Добавить', 'Add')}</button>
      <button class="btn sm" disabled=${busy} onClick=${() => onDone()}>${provider ? L('Закрыть', 'Close') : L('Отмена', 'Cancel')}</button>
    </div>
    ${provider && html`<${ListStatus} provider=${provider.id} status=${provider} />`}
    <${Err} error=${error} />
  </div>`;
}

export function CompatibleList(): VNode {
  const app = svc('app');
  const list = app.catalog.value?.compatible ?? [];
  /** The provider being edited: an id, `new`, or null. */
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  async function remove(p: CompatibleProvider) {
    const r = await call('compatible.remove', { id: p.id });
    if (!r.ok) return setError(r.error);
    applyResult(r.value);
    setError(null);
  }
  return html`<section class="set-sec">
    <h4 class="set-h">${L('OpenAI-совместимые', 'OpenAI-compatible')}</h4>
    <div class="p-note">${L('Любой сервер с API OpenAI: Ollama, LM Studio, vLLM, Venice, RunPod и другие. Их можно добавить сколько угодно; ключ необязателен.', 'Any server with OpenAI\'s API: Ollama, LM Studio, vLLM, Venice, RunPod and others. Add as many as you like; a key is optional.')}</div>
    ${list.map((p) => (editing === p.id
      ? html`<${CompatibleEditor} key=${p.id} provider=${p} onDone=${(next?: string) => setEditing(next ?? null)} />`
      : html`<div class="key-row" key=${p.id}>
          <div class="key-top"><b>${p.name}</b><code class="key-mask">${p.baseUrl}</code>${app.secrets.value?.added[p.id] && html`<span class="st on">${L('с ключом', 'with key')}</span>`}<span class="grow"></span>
            <button class="btn sm" onClick=${() => setEditing(p.id)}>${L('Настроить', 'Configure')}</button><button class="btn sm" onClick=${() => void remove(p)}>${L('Удалить', 'Remove')}</button></div>
          <${ListStatus} provider=${p.id} status=${p} />
        </div>`))}
    ${editing === 'new' ? html`<${CompatibleEditor} key="new" provider=${null} onDone=${(next?: string) => setEditing(next ?? null)} />`
      : html`<div class="row"><button class="btn sm" onClick=${() => setEditing('new')}>${L('Добавить провайдер', 'Add a provider')}</button></div>`}
    <${Err} error=${error} />
  </section>`;
}
