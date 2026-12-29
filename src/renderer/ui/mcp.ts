import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { AppError, Result } from '../../shared/errors.ts';
import { plainJson, type McpImportResult, type McpServerInfo, type McpStatus } from '../../shared/mcp.ts';
import { call } from '../bridge.ts';
import { L, ruCount } from '../i18n.ts';
import { jsonProblem } from '../logic/json.ts';
import { Button, InlineError, Toggle } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { JsonArea } from './providers.ts';
import { toldMcp } from './state.ts';

const EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Documents"]
    }
  }
}`;

/** What is known of the server beyond being on: nothing until it was checked. */
function StatusChip({ status, on }: { status: McpStatus | 'checking' | null; on: boolean }): VNode {
  if (!on) return html`<span class="st off">${L('выключен', 'off')}</span>`;
  if (status === null) return html`<span class="st off">${L('не проверен', 'not checked')}</span>`;
  if (status === 'checking') return html`<span class="st off">${L('проверяю…', 'checking…')}</span>`;
  if (status.state === 'connected') return html`<span class="st on">${L('работает', 'works')} · ${L(ruCount(status.tools, 'инструмент', 'инструмента', 'инструментов'), `${status.tools} tool${status.tools === 1 ? '' : 's'}`)}</span>`;
  return html`<span class="st bad">${status.state === 'failed' ? L('не работает', 'does not work') : L('нужен вход', 'needs sign-in')}</span>`;
}

/** `fresh`: the import that just brought it. */
function ServerRow({ server, fresh, onChange }: { server: McpServerInfo; fresh: McpImportResult | null; onChange: (servers: McpServerInfo[]) => void }): VNode {
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(pending: Promise<Result<McpServerInfo[]>>) {
    setBusy(true);
    const r = await pending;
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) onChange(r.value);
    return r.ok;
  }
  const [status, setStatus] = useState<McpStatus | 'checking' | null>(null);
  async function check() {
    setStatus('checking');
    const r = await call('mcp.check', { name: server.name });
    setStatus(r.ok ? r.value : null);
    setError(r.ok ? null : r.error);
    // It works again: the chat tells of its next failure.
    if (r.ok && r.value.state === 'connected') toldMcp.value = toldMcp.value.split(',').filter((name) => name !== server.name).join(',');
  }
  // A server that was just added or turned on tells at once whether it works.
  useEffect(() => {
    if (fresh && server.enabled) void check();
  }, [fresh]);
  // The chat says that this page tells why it does not work.
  const told = toldMcp.value.split(',').includes(server.name);
  useEffect(() => {
    if (told && server.enabled && status === null) void check();
  }, [told]);
  const askRemove = () => {
    confirmAsk.value = {
      title: L(`Удалить MCP-сервер ${server.name}?`, `Remove the MCP server ${server.name}?`),
      text: L('Его настройки и сохранённые значения env и headers удалятся. Это нельзя отменить.', 'Its settings and the saved env and headers values are removed. This cannot be undone.'),
      ok: L('Удалить', 'Remove'),
      run: () => run(call('mcp.remove', { name: server.name })),
    };
  };
  const target = server.command !== undefined ? [server.command, ...(server.args ?? [])].join(' ') : server.url ?? '';
  const secrets = [...server.env, ...server.headers];
  return html`<div class="key-row">
    <div class="key-top">
      <b>${server.name}</b>
      <${StatusChip} status=${server.enabled ? status : null} on=${server.enabled} />
      <span class="grow"></span>
      <${Toggle} id=${'mcp-' + server.name} on=${server.enabled} label=${L('Включить ', 'Enable ') + server.name} disabled=${busy}
        onChange=${(enabled: boolean) => {
          setStatus(null);
          void run(call('mcp.setEnabled', { name: server.name, enabled })).then((done) => { if (done && enabled) void check(); });
        }} />
      ${server.enabled && html`<${Button} small disabled=${busy || status === 'checking'} onClick=${() => void check()}>${L('Проверить', 'Check')}<//>`}
      <${Button} small disabled=${busy} onClick=${askRemove}>${L('Удалить', 'Remove')}<//>
    </div>
    ${server.description && html`<div class="p-note">${server.description}</div>`}
    <code class="mcp-target">${target}</code>
    ${status !== null && status !== 'checking' && status.state === 'failed' && html`<div class="p-note err mcp-err">${status.error}</div>`}
    ${status !== null && status !== 'checking' && status.state === 'needs-auth' && html`<div class="p-note">${L('Серверу нужен вход через браузер (OAuth), его приложение пока не умеет.', 'The server needs a sign-in in the browser (OAuth), which the app does not support yet.')}</div>`}
    ${secrets.length > 0 && html`<div class="p-note">${L('В хранилище секретов: ', 'In the secret store: ')}${secrets.join(', ')}</div>`}
    <${InlineError} error=${error} />
  </div>`;
}

function ImportForm({ onImported }: { onImported: (result: McpImportResult) => void }): VNode {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const problem = text.trim() ? jsonProblem(plainJson(text)) : null;
  async function submit() {
    setBusy(true);
    const r = await call('mcp.import', { json: text });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setError(null);
    setText('');
    onImported(r.value);
  }
  return html`<div class="key-row">
    <div class="key-top"><b>${L('Импорт JSON', 'Import JSON')}</b></div>
    <div class="p-note">${L('Вставьте блок «mcpServers» из инструкции сервера или из настроек Claude Desktop, Claude Code, Cursor или VS Code. Значения env и headers сохраняются в системном хранилище секретов.', 'Paste an "mcpServers" block from a server\'s instructions or from the settings of Claude Desktop, Claude Code, Cursor or VS Code. The values of env and headers are kept in the OS secret store.')}</div>
    <${JsonArea} value=${text} onInput=${setText} label=${L('Конфигурация MCP-серверов', 'MCP server configuration')} placeholder=${EXAMPLE} />
    ${problem && html`<div class="p-note warn">${L('Строка ', 'Line ')}${problem.line}: ${problem.message}</div>`}
    <div class="row"><${Button} small kind="primary" disabled=${busy || !text.trim() || !!problem} onClick=${() => void submit()}>${L('Импортировать', 'Import')}<//></div>
    <${InlineError} error=${error} title=${L('Не удалось импортировать', 'Could not import')} />
  </div>`;
}

export function McpSettings(): VNode {
  const [servers, setServers] = useState<McpServerInfo[] | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [last, setLast] = useState<McpImportResult | null>(null);
  useEffect(() => { void call('mcp.list').then((r) => (r.ok ? setServers(r.value) : setError(r.error))); }, []);
  // Changed servers are new to the user: one that does not work is told of again.
  const changed = (next: McpServerInfo[]) => {
    toldMcp.value = '';
    setServers(next);
  };
  const imported = (result: McpImportResult) => {
    changed(result.servers);
    setLast(result);
  };
  return html`
    <section class="set-sec prov">
      <div class="p-note">${L('Агент получает инструменты подключённых серверов. Изменения перезапускают процессы pi.', 'The agent gets the tools of the connected servers. Changes restart the pi processes.')}</div>
      <${InlineError} error=${error} />
      ${servers?.map((s) => html`<${ServerRow} key=${s.name} server=${s} fresh=${last && (last.added.includes(s.name) || last.replaced.includes(s.name)) ? last : null} onChange=${changed} />`)}
      ${servers && servers.length === 0 && html`<div class="p-note">${L('Серверов пока нет.', 'No servers yet.')}</div>`}
      ${last && html`<div class="p-note">
        ${last.added.length > 0 && html`<div>${L('Добавлены: ', 'Added: ')}${last.added.join(', ')}</div>`}
        ${last.replaced.length > 0 && html`<div>${L('Заменены: ', 'Replaced: ')}${last.replaced.join(', ')}</div>`}
        ${last.warnings.length > 0 && html`<div>${L('Замечания к импорту:', 'Notes on the import:')}</div>`}
        ${last.warnings.map((w) => html`<div class="warn">${w}</div>`)}
      </div>`}
      <${ImportForm} onImported=${imported} />
    </section>`;
}
