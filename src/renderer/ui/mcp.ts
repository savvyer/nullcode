import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { AppError, Result } from '../../shared/errors.ts';
import { plainJson, type McpImportResult, type McpServerInfo } from '../../shared/mcp.ts';
import { call } from '../bridge.ts';
import { L } from '../i18n.ts';
import { jsonProblem } from '../logic/json.ts';
import { Button, InlineError, Toggle } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { JsonArea } from './providers.ts';

const EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "~/Documents"]
    }
  }
}`;

function ServerRow({ server, onChange }: { server: McpServerInfo; onChange: (servers: McpServerInfo[]) => void }): VNode {
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(pending: Promise<Result<McpServerInfo[]>>) {
    setBusy(true);
    const r = await pending;
    setBusy(false);
    setError(r.ok ? null : r.error);
    if (r.ok) onChange(r.value);
  }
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
      <span class=${'st ' + (server.enabled ? 'on' : 'off')}>${server.enabled ? L('включён', 'on') : L('выключен', 'off')}</span>
      <span class="grow"></span>
      <${Toggle} id=${'mcp-' + server.name} on=${server.enabled} label=${L('Включить ', 'Enable ') + server.name} disabled=${busy}
        onChange=${(enabled: boolean) => void run(call('mcp.setEnabled', { name: server.name, enabled }))} />
      <${Button} small disabled=${busy} onClick=${askRemove}>${L('Удалить', 'Remove')}<//>
    </div>
    ${server.description && html`<div class="p-note">${server.description}</div>`}
    <code class="mcp-target">${target}</code>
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
  const imported = (result: McpImportResult) => {
    setServers(result.servers);
    setLast(result);
  };
  return html`
    <section class="set-sec prov">
      <div class="p-note">${L('Агент получает инструменты подключённых серверов. Изменения перезапускают процессы pi.', 'The agent gets the tools of the connected servers. Changes restart the pi processes.')}</div>
      <${InlineError} error=${error} />
      ${servers?.map((s) => html`<${ServerRow} key=${s.name} server=${s} onChange=${setServers} />`)}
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
