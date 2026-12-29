import { computed } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { GIT_FOR_WINDOWS_URL, keyHolder } from '../../shared/api.ts';
import { isWebUrl } from '../../shared/browser.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';
import { failedMcpServers } from '../../shared/mcp.ts';
import { terminalText } from '../../shared/terminal.ts';
import { unwrapWeb } from '../../shared/web.ts';
import { call } from '../bridge.ts';
import { reg, svc } from '../ctx.ts';
import { L, locale, T, tx, type Tx } from '../i18n.ts';
import { foldContext, lineDiff, parsePatch, type DiffLine } from '../../shared/diff.ts';
import { errorText, showsDetail } from '../logic/errors.ts';
import { fmtDuration, fmtK } from '../logic/format.ts';
import { browserCall, type CompactionItem, type ErrorItem, type ExtUiItem, type Item, type NoticeItem, type QueuedItem, type TextItem, type ThinkingItem, type ToolItem, type UserItem, writtenLines } from '../logic/transcript.ts';
import { isLive, type ErrorActionProps, type ItemProps, type SessionView } from '../types.ts';
import { Button, CopyButton, DiffText, I, IC, useStickToBottom } from './kit/index.ts';
import { Elapsed } from './activity.ts';
import { Markdown } from './md.ts';
import { composer, toast } from './state.ts';

export const EFFORT_LABEL: Record<ThinkingLevel, Tx> = {
  off: T('Без размышлений', 'Off'),
  minimal: T('Минимальный', 'Minimal'),
  low: T('Низкий', 'Low'),
  medium: T('Средний', 'Medium'),
  high: T('Высокий', 'High'),
  xhigh: T('Очень высокий', 'Extra high'),
  max: T('Максимальный', 'Max'),
};

const secs = (ms: number | null) => fmtDuration(ms, locale.value);
const chipIcon = (kind: string) => (kind === 'chat' ? IC.chat : kind === 'element' ? IC.pointer : kind === 'folder' ? IC.folder : kind === 'image' ? IC.image : IC.file);

export function UserItemView({ it }: ItemProps): VNode {
  const u = it as UserItem;
  return html`<div class="u"><div class="u-b">
    ${u.chips.length > 0 && html`<div class="att-row in-msg">${u.chips.map((c, i) => html`<span class="att" key=${i} data-tip=${c.path}><${I} d=${chipIcon(c.kind)} /><span class="att-n">${c.name}</span></span>`)}</div>`}
    ${u.text}</div></div>`;
}

export const QUEUED_STEER = () => L('В очереди: после текущего шага', 'Queued: after the current step');

function QueuedMessage({ it, s }: { it: QueuedItem; s: SessionView }): VNode {
  const agent = svc('agent');
  const [moving, run] = useRun();
  const steer = it.mode === 'steer';
  // Stopping a turn leaves pi's queue as it is, and pi delivers it with the next prompt.
  const busy = s.busy.value;
  const mark = !busy ? L('Уйдёт со следующим сообщением', 'Goes with your next message')
    : steer ? QUEUED_STEER() : L('В очереди: когда агент закончит', 'Queued: when the agent finishes');
  const compacting = useMemo(() => computed(() => s.activity.value?.kind === 'compacting'), [s]).value;
  const other = steer ? L('Отправить, когда закончит', 'Send when it finishes') : L('Отправить после шага', 'Send after this step');
  return html`<div class="queued"><${UserItemView} it=${it} s=${s} /><div class="queued-m">${mark}
    ${busy && !compacting && isLive(s) && html`<${Button} kind="quiet" disabled=${moving} onClick=${() => run(() => agent.setQueueMode(s, it, steer ? 'followUp' : 'steer'))}>${other}<//>`}
    ${isLive(s) && !compacting && html`<${Button} kind="quiet" icon=${IC.pencil} disabled=${moving} onClick=${() => run(async () => { if (await agent.dequeue(s, it)) composer.api?.focus(); })}>${L('Изменить', 'Edit')}<//>`}
  </div></div>`;
}

/** Messages the model has not got yet, under everything else in the chat. */
export function Queued({ s }: { s: SessionView }): VNode {
  // The transcript is a new object at every frame of a stream, its queue only when it changes. The
  // chat keeps this component when it shows another session (a draft becomes a session): `useComputed`
  // would go on reading the first one.
  const queued = useMemo(() => computed(() => s.t.value.queued), [s]).value;
  return html`${queued.map((it) => html`<${QueuedMessage} key=${it.id} it=${it} s=${s} />`)}`;
}

export function TextItemView({ it }: ItemProps): VNode {
  return html`<${Markdown} text=${(it as TextItem).text} />`;
}

export function ThinkingItemView({ it, alone = false }: ItemProps & StepProps): VNode {
  const th = it as ThinkingItem;
  const [open, setOpen] = useState(alone);
  const took = secs(th.durationMs);
  const label = th.live ? L('Размышляю…', 'Thinking…') : took ? L(`Размышления · ${took}`, `Thought for ${took}`) : L('Размышления', 'Thoughts');
  return html`<div class="step">
    <button class="step-h" aria-expanded=${open} disabled=${!th.text} onClick=${() => setOpen(!open)}>
      <span class=${'step-n' + (th.live ? ' shim' : '')}>${label}</span><span class="grow"></span>${th.text && html`<${I} d=${IC.chev} cls=${open ? 'rot' : ''} />`}
    </button>
    ${(open || th.live) && th.text && html`<div class=${'think-b' + (th.live && !open ? ' tail' : '')}>${th.text}</div>`}
  </div>`;
}

/** `alone`: the only step under its line of the chat, so opening that line opens the step. */
export interface StepProps { alone?: boolean }

const MAX_BODY = 200_000;
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Diff lines of edit calls by tool item (items keep their identity while unchanged). */
const editLines = new WeakMap<ToolItem, DiffLine[] | null>();

const plainLines = (text: string, kind: 'del' | 'add'): DiffLine[] => (text ? text.replace(/\n$/, '').split('\n').map((line) => ({ kind, text: line })) : []);

/**
 * Diff lines of an edit call: pi's patch, else a diff of each `oldText` → `newText`. While the
 * model is still writing the call the item changes every frame, so it shows old and new text
 * without the line diff, whose table can take milliseconds.
 */
function editDiff(t: ToolItem): DiffLine[] | null {
  if (editLines.has(t)) return editLines.get(t)!;
  const patch = str((t.details as { patch?: unknown } | undefined)?.patch);
  let lines: DiffLine[] | null = patch ? parsePatch(patch) : null;
  if (!lines && Array.isArray(t.args['edits'])) {
    const pending = t.status === 'pending';
    lines = (t.args['edits'] as Array<{ oldText?: unknown; newText?: unknown }>).flatMap((e, i) => [
      ...(i > 0 ? [{ kind: 'hunk' as const, text: '…' }] : []),
      ...(pending ? [...plainLines(str(e.oldText), 'del'), ...plainLines(str(e.newText), 'add')] : foldContext(lineDiff(str(e.oldText), str(e.newText)))),
    ]);
  }
  editLines.set(t, lines);
  return lines;
}

/** Lines a finished edit or write changed. */
export function diffStat(t: ToolItem): { added: number; removed: number } {
  if (t.name === 'write') return writtenLines(t) ?? { added: 0, removed: 0 };
  const lines = t.status === 'done' && t.name === 'edit' ? editDiff(t) : null;
  return { added: lines?.filter((l) => l.kind === 'add').length ?? 0, removed: lines?.filter((l) => l.kind === 'del').length ?? 0 };
}

export function DiffStat({ added, removed }: { added: number; removed: number }): VNode | null {
  return added + removed === 0 ? null : html`<span class="diff-n"><span class="plus">+${added}</span> <span class="minus">−${removed}</span></span>`;
}

function argsText(args: Record<string, unknown>): string {
  const json = JSON.stringify(args);
  return json === '{}' ? '' : json.slice(0, 160);
}

export function toolView(t: ToolItem): { label: string; target: string; kind: 'code' | 'term' | 'diff'; text: string; lines: DiffLine[] | null } {
  const a = t.args;
  const path = str(a['path']) || str(a['file_path']);
  const failed = t.status === 'error';
  const browser = browserCall(t.name, a);
  if (browser) {
    return { label: L('Браузер', 'Browser'), target: [browser.action, str(browser.args['url']) || str(browser.args['expression']) || argsText(browser.args)].filter(Boolean).join(' '), kind: 'code', text: t.output, lines: null };
  }
  switch (t.name) {
    case 'read': {
      const range = typeof a['offset'] === 'number' ? `:${a['offset']}${typeof a['limit'] === 'number' ? `+${a['limit']}` : ''}` : '';
      return { label: L('Чтение', 'Read'), target: path + range, kind: 'code', text: t.output, lines: null };
    }
    case 'write':
      return { label: L('Запись', 'Write'), target: path, kind: 'code', text: failed ? t.output : str(a['content']), lines: null };
    case 'edit':
      return { label: L('Правка', 'Edit'), target: path, kind: failed ? 'code' : 'diff', text: t.output, lines: failed ? null : editDiff(t) };
    case 'bash':
      return { label: a['background'] === true ? L('Фоновая команда', 'Background command') : L('Команда', 'Command'), target: str(a['command']), kind: 'term', text: `$ ${str(a['command'])}${t.output ? '\n' + terminalText(t.output).replace(/\n$/, '') : ''}`, lines: null };
    case 'grep':
    case 'find':
    case 'ls':
      return { label: t.name === 'ls' ? L('Файлы', 'Files') : L('Поиск', 'Search'), target: [str(a['pattern']), path].filter(Boolean).join('  '), kind: 'code', text: t.output, lines: null };
    case 'web_search':
      return { label: L('Поиск в вебе', 'Web search'), target: str(a['query']), kind: 'code', text: unwrapWeb(t.output), lines: null };
    case 'web_fetch':
      return { label: L('Страница', 'Web page'), target: Array.isArray(a['urls']) ? a['urls'].map(str).join('  ') : '', kind: 'code', text: unwrapWeb(t.output), lines: null };
    // `load_tool`: sessions of nullcode 0.7 and older.
    case 'load_tool':
      return { label: L('Подключение инструментов', 'Loading tools'), target: str(a['name']), kind: 'code', text: t.output, lines: null };
    case 'background_stop':
    // Sessions of nullcode before `background_stop`.
    case 'bash_stop':
    case 'subagent_stop':
      return { label: L('Остановка фоновой задачи', 'Stop background task'), target: str(a['id']), kind: 'code', text: t.output, lines: null };
    case 'tool_search':
      return { label: L('Поиск инструментов', 'Tool search'), target: str(a['query']), kind: 'code', text: t.output, lines: null };
    case 'codemode': {
      const code = str(a['code']) || str(a['script']);
      return { label: L('Скрипт', 'Script'), target: code.split('\n')[0] ?? '', kind: 'code', text: t.output ? `${code}\n\n${t.output}` : code, lines: null };
    }
    default: {
      return { label: t.name || L('Инструмент', 'Tool'), target: argsText(a), kind: 'code', text: t.output, lines: null };
    }
  }
}

/** The right end of a tool row: how the call ended, or how far it is. */
function toolState(t: ToolItem): string | VNode {
  switch (t.status) {
    case 'pending':
      return L('готовится', 'preparing');
    case 'running':
      return t.startedAt !== null ? html`<${Elapsed} since=${t.startedAt} />` : '';
    case 'cancelled':
      return L('прервано', 'interrupted');
    case 'error':
      return L('ошибка', 'failed');
    case 'done':
      return secs(t.durationMs);
  }
}

export function ToolItemView({ it, alone = false }: ItemProps & StepProps): VNode {
  const t = it as ToolItem;
  const v = toolView(t);
  const [open, setOpen] = useState(alone);
  const body = v.text.length > MAX_BODY ? v.text.slice(0, MAX_BODY) + '\n…' : v.text;
  const hasBody = !!(v.lines?.length || body);
  // While the model writes the call (pending) or it runs, its body grows at the bottom.
  const pre = useStickToBottom(t.status === 'pending' || t.status === 'running');
  const { added, removed } = diffStat(t);
  return html`<div class=${'step tool ' + t.status}>
    <button class="step-h" aria-expanded=${open} disabled=${!hasBody && t.images.length === 0} onClick=${() => setOpen(!open)}>
      <span class=${'step-n' + (t.status === 'running' || t.status === 'pending' ? ' shim' : '')}>${v.label}</span>
      <code class="step-t" data-tip=${v.target}>${v.target}</code>
      <${DiffStat} added=${added} removed=${removed} />
      <span class="step-d">${toolState(t)}</span>
      ${(hasBody || t.images.length > 0) && html`<${I} d=${IC.chev} cls=${open ? 'rot' : ''} />`}
    </button>
    ${open && hasBody && html`<pre ref=${pre} class=${'tool-b ' + v.kind}>${v.lines ? html`<${DiffText} lines=${v.lines} />` : body}</pre>`}
    ${open && t.images.length > 0 && html`<div class="tool-imgs">${t.images.map((src, i) => html`<img key=${i} src=${src} alt="" />`)}</div>`}
  </div>`;
}

export function CompactionItemView({ it }: ItemProps): VNode {
  const c = it as CompactionItem;
  const [open, setOpen] = useState(false);
  const auto = c.reason === 'threshold' || c.reason === 'overflow';
  // The size after it is known only where the compaction was seen live.
  const sizes = c.tokensBefore === null ? '' : c.tokensAfter === null ? L(`: было ${fmtK(c.tokensBefore)} токенов`, ` from ${fmtK(c.tokensBefore)} tokens`)
    : `: ${fmtK(c.tokensBefore)} → ${fmtK(c.tokensAfter)} ${L('токенов', 'tokens')}`;
  return html`<div>
    <div class="compact"><span class="rule"></span>
      <button aria-expanded=${open} onClick=${() => setOpen(!open)}>${auto ? L('Автосжатие', 'Auto-compacted') : L('Контекст сжат', 'Context compacted')}${sizes} <${I} d=${IC.chev} cls=${open ? 'rot' : ''} /></button>
    <span class="rule"></span></div>
    ${open && html`<div class="compact-b">
      <div class="p-note">${L('Сводка заменяет старые сообщения в запросе к модели; исходные записи остаются в журнале сессии.', 'The summary replaces older messages in the model request; the original entries stay in the session log.')}</div>
      ${c.summary && html`<${Markdown} text=${c.summary} />`}
    </div>`}
  </div>`;
}

function noticeText(n: NoticeItem): string {
  const d = n.data;
  switch (n.code) {
    case 'aborted':
      return L('Остановлено.', 'Stopped.');
    case 'length':
      return L('Ответ оборван: модель достигла лимита длины.', 'The reply was cut off: the model hit its length limit.');
    case 'empty':
      return L('Модель закончила без ответа. Напишите ей ещё раз.', 'The model ended without a reply. Write to it again.');
    case 'compaction-failed': {
      const why = String(d['message'] ?? '').replace(/^Compaction failed: /, '');
      if (why.startsWith('Nothing to compact')) return L('Сжимать пока нечего: чат короткий.', 'Nothing to compact yet: the chat is short.');
      return L(`Сжатие не удалось${why ? `: ${why}` : '.'}`, `Compaction failed${why ? `: ${why}` : '.'}`);
    }
    case 'model-change':
      return L(`Модель: ${d['model']}`, `Model: ${d['model']}`);
    case 'effort-change': {
      const label = tx(EFFORT_LABEL[String(d['level']) as ThinkingLevel]) || String(d['level']);
      return L(`Уровень усилий: ${label.toLowerCase()}`, `Effort: ${label.toLowerCase()}`);
    }
    case 'ext-notify': {
      const text = String(d['message'] ?? '');
      const servers = failedMcpServers(text);
      return servers.length > 0 ? L(`Не работают MCP-серверы: ${servers.join(', ')}. Причины — в Настройках → MCP.`, `MCP servers that do not work: ${servers.join(', ')}. Settings → MCP tells why.`) : text;
    }
    case 'ext-error':
      return L(`Ошибка расширения: ${d['message']}`, `Extension error: ${d['message']}`);
    case 'cache-lost':
      return L(`Кэш промпта был сброшен: модель перечитала ${fmtK(Number(d['tokens']))} токенов чата.`, `The prompt cache was lost: the model reread ${fmtK(Number(d['tokens']))} tokens of the chat.`);
  }
}

export function NoticeItemView({ it }: ItemProps): VNode {
  const n = it as NoticeItem;
  return html`<div class=${'note ' + n.tone}><span>${noticeText(n)}</span></div>`;
}

function useRun(): [boolean, (fn: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return [busy, run];
}

/** `open-keys`: Settings → Providers (registered by the providers feature), at the form of the provider whose key pi missed. */
export function OpenKeysAction({ error }: ErrorActionProps): VNode | null {
  const settings = svc('settings');
  const provider = error.detail?.['provider'];
  const holder = typeof provider === 'string' ? keyHolder(provider) : null;
  return html`<${Button} small kind="primary" icon=${IC.key} onClick=${() => settings.open('keys', holder)}>${L('Подключить', 'Connect')}<//>`;
}

/** `restart`: re-opens the session, which starts pi again. */
export function RestartAction({ s }: ErrorActionProps): VNode | null {
  const sessions = svc('sessions');
  const [busy, run] = useRun();
  if (!s || !isLive(s)) return null;
  return html`<${Button} small icon=${IC.refresh} disabled=${busy} onClick=${() => run(() => sessions.reopen(s))}>${L('Перезапустить pi', 'Restart pi')}<//>`;
}

export function InstallGitBashAction({ error }: ErrorActionProps): VNode {
  const [busy, run] = useRun();
  const detail = error.detail?.['installUrl'];
  const installUrl = typeof detail === 'string' && isWebUrl(detail) ? detail : GIT_FOR_WINDOWS_URL;
  const open = () => run(async () => {
    const r = await call('system.openExternal', { url: installUrl });
    if (!r.ok) toast(r.error);
  });
  return html`<${Button} small kind="primary" icon=${IC.external} disabled=${busy} onClick=${open}>${L('Открыть страницу загрузки', 'Open the download page')}<//><${CopyButton} text=${installUrl} small label=${L('Копировать ссылку', 'Copy link')} />`;
}

export function RetryModelsAction(): VNode | null {
  const app = svc('app');
  const [busy, run] = useRun();
  return html`<${Button} small icon=${IC.refresh} disabled=${busy} onClick=${() => run(() => app.refreshModels())}>${L('Обновить список', 'Refresh the list')}<//>`;
}

export function ErrorCard({ error, s }: ErrorActionProps): VNode {
  const text = errorText(error);
  const Action = text.action ? reg('ui.errorActions').get(text.action)?.component : undefined;
  return html`<div class=${'err-card' + (error.code === 'no-api-key' ? ' first-run' : '')} role="alert">
    <div class="err-h"><${I} d=${error.code === 'no-api-key' ? IC.key : IC.warn} /><b>${tx(text.title)}</b></div>
    ${text.hint && html`<div class="err-hint">${tx(text.hint)}</div>`}
    ${showsDetail(error) && html`<code class="err-detail">${error.message.slice(0, 1200)}</code>`}
    ${Action && html`<div class="row"><${Action} error=${error} s=${s} /></div>`}
  </div>`;
}

export function ErrorItemView({ it, s }: ItemProps): VNode {
  return html`<${ErrorCard} error=${(it as ErrorItem).error} s=${s} />`;
}

export function ExtUiItemView({ it, s }: ItemProps): VNode {
  const x = it as ExtUiItem;
  const agent = svc('agent');
  const r = x.request;
  const [value, setValue] = useState(typeof r['prefill'] === 'string' ? r['prefill'] : '');
  const answer = (a: { value?: string; confirmed?: boolean; cancelled?: boolean }) => (isLive(s) ? agent.respondUi(s, r.id, a) : undefined);
  const options = Array.isArray(r.options) ? (r.options as unknown[]).map((o) => (typeof o === 'string' ? o : String((o as { label?: unknown })?.label ?? o))) : [];
  const done = x.answer;
  return html`<div class=${'ext' + (done ? ' done' : '')}>
    <div class="ext-h"><${I} d=${IC.puzzle} />${r.title || L('Запрос расширения', 'Extension request')}</div>
    ${r.message && html`<div class="ext-m">${r.message}</div>`}
    ${done
      ? html`<div class="ext-r">${done.cancelled ? L('Отменено', 'Cancelled') : done.confirmed !== undefined ? (done.confirmed ? L('Да', 'Yes') : L('Нет', 'No')) : done.value}</div>`
      : r.method === 'select'
        ? html`<div class="row">${options.map((o) => html`<${Button} small onClick=${() => answer({ value: o })}>${o}<//>`)}<${Button} small onClick=${() => answer({ cancelled: true })}>${L('Отмена', 'Cancel')}<//></div>`
        : r.method === 'confirm'
          ? html`<div class="row"><${Button} small kind="primary" onClick=${() => answer({ confirmed: true })}>${L('Да', 'Yes')}<//><${Button} small onClick=${() => answer({ confirmed: false })}>${L('Нет', 'No')}<//></div>`
          : html`<div class="ext-f">
              ${r.method === 'editor'
                ? html`<textarea class="txt area" rows="6" value=${value} onInput=${(e: Event) => setValue((e.target as HTMLTextAreaElement).value)}></textarea>`
                : html`<input class="txt" placeholder=${typeof r['placeholder'] === 'string' ? r['placeholder'] : ''} value=${value} onInput=${(e: Event) => setValue((e.target as HTMLInputElement).value)} onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter') answer({ value }); }} />`}
              <div class="row"><${Button} small kind="primary" onClick=${() => answer({ value })}>${L('Ответить', 'Submit')}<//><${Button} small onClick=${() => answer({ cancelled: true })}>${L('Отмена', 'Cancel')}<//></div>
            </div>`}
  </div>`;
}

/** Shown for an item kind that no feature registered a view for. */
export function FallbackItemView({ it }: { it: Item }): VNode {
  const what = it.kind === 'tool' ? `${it.name} ${JSON.stringify(it.args).slice(0, 80)}` : '';
  return html`<div class="fallback">[${it.kind}] ${what} — ${L('нет функции для отображения', 'no feature renders this')}</div>`;
}
