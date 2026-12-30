/**
 * A prompt replays the recorded pi turn (recorded-session.json, made by scripts/record-mock-session.ts).
 *
 * URL switches: `?nokey` (no provider key: first-run state), `?empty` (no sessions), `?lang=en`, `?theme=light|dark`,
 * `?nobash` (Windows without Git Bash), `?offline` (model list from cache with a network error, failing update check), `?uptodate` (update check finds no newer release), `?manualupdate` (a copy that cannot update itself),
 * `?nodocker` (Docker is not running),
 * `?conflict` (the first revert reports a conflict), `?speed=2` (replay speed).
 * Prompt words: `fail` (provider error), `crash` (pi exits), `dialog` (an extension asks first), `prefill` (a server that reports reading the prompt, with its cache lost).
 */
import { WORKTREE_BRANCH_PREFIX, canWorktree, worktreeName, type GitInfo } from '../../shared/worktrees.ts';
import { AGENT_DEFAULTS, DEFAULT_EFFORT, DEFAULT_IDLE_STOP_MINUTES, DEFAULT_MODEL, GIT_FOR_WINDOWS_URL, isAddedProvider, KEY_OWNERS, keyName, keyOwner, keyTail, LLAMA_CPP, modelRef, OPENCODE_GO, parseModelRef, THEMES, type AgentSettings, type AppSettings, type CallArg, type CallName, type CallResult, type CatalogState, type EventMap, type ModelChoice, type ModelInfo, type ProjectInfo, type SecretsStatus, type SessionSummary, type UpdateState } from '../../shared/api.ts';
import { chatBlock, fileBlock } from '../../shared/attachment-blocks.ts';
import { DEFAULT_EMULATION, EMPTY_BROWSER_STATE, isHistoryTarget, normalizeAddress, type BrowserState, type BrowserTabState } from '../../shared/browser.ts';
import type { CheckpointInfo } from '../../shared/checkpoints.ts';
import type { SubagentSnapshot } from '../../shared/subagents.ts';
import type { ProcessSnapshot } from '../../shared/processes.ts';
import { addTasks, EMPTY_LIST, formatTasks, type Task } from '../../shared/tasks.ts';
import { Emitter } from '../../shared/emitter.ts';
import { errorMessage, fail, ok, type Result } from '../../shared/errors.ts';
import { activeBranch, planFork } from '../../shared/fork.ts';
import { fuzzyMatch, lastSegment, rankEntries, splitQuery } from '../../shared/fuzzy.ts';
import type { NullcodeBridge } from '../../shared/ipc.ts';
import { dropQueued, messageText, moveQueued, type AgentMessage, type PiEvent, type PiQueue, type PiSessionStats, type PiSlashCommand, type PiState, type SessionEntry, type ThinkingLevel } from '../../shared/pi-types.ts';
import { buildCatalog, type OpenCodeModel } from '../../main/catalog/map.ts';
import { addedConfigs, addedModelInfos, cleanCompatible, cleanLlama, cleanSettings, modelInfos, parseCompatibleList, type ListedModel } from '../../main/catalog/added.ts';
import type { PiModelEntry } from '../../main/catalog/map.ts';
import { parentOf } from '../logic/completer.ts';
import { mockGitChanges, mockRefs, mockSessionChanges, mockText } from './changes.ts';
import { mergeServers, parseMcpImport } from '../../main/mcp-import.ts';
import type { McpServerInfo } from '../../shared/mcp.ts';
import modelList from '../../../test/fixtures/opencode-go-models.json';
import recorded from './recorded-session.json';

interface Recorded {
  prompt: string;
  sessionId: string;
  events: PiEvent[];
  entries: { entries: SessionEntry[]; leafId: string };
  checkpoints: CheckpointInfo[];
  contents: Record<string, { text: string | null; binary: boolean; size: number; existed: boolean }>;
}
const REC = recorded as unknown as Recorded;
const params = new URLSearchParams(location.search);
const SPEED = Math.max(0.1, Number(params.get('speed') ?? 1) || 1);
const NOTES = '/home/demo/notes';
const SITE = '/home/demo/website';

/** A replayed turn gives its checkpoints new ids after the recorded ones. */
const recordedId = (id: string) => id.replace(/_r\d+.*$/, '');

/** What a recorded call left in its file. */
function written(cp: CheckpointInfo, old: string | null): string | null {
  for (const e of REC.entries.entries) {
    const message = e.type === 'message' && 'message' in e ? e.message as AgentMessage : null;
    if (message?.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type !== 'toolCall' || block.id !== recordedId(cp.toolCallId)) continue;
      const args = block.arguments as { content?: string; edits?: Array<{ oldText: string; newText: string }> };
      return args.content ?? (args.edits ?? []).reduce((text, edit) => text.replace(edit.oldText, () => edit.newText), old ?? '');
    }
  }
  return old;
}

interface MockSession {
  summary: SessionSummary;
  entries: SessionEntry[];
  leafId: string | null;
  model: string;
  level: ThinkingLevel;
  checkpoints: CheckpointInfo[];
  turns: number;
  abort: (() => void) | null;
  /** Messages sent during the turn that the model has not got yet. */
  queue: PiQueue;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms / SPEED));
let seq = 0x1a2b3c00;
const entryId = () => (++seq).toString(16).slice(-8);
const uuid = () => `01a2${(++seq).toString(16).padStart(4, '0')}-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

/** A few models of the other providers (the mock cannot read pi-ai's data files). */
const otherModel = (provider: string, id: string, name: string, contextWindow: number): ModelInfo => ({
  ref: modelRef(provider, id), id, name, provider, api: 'openai-completions', reasoning: true, effortLevels: ['off', 'low', 'medium', 'high'], defaultEffort: null,
  contextWindow, maxTokens: 32_000, input: ['text'], cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 }, free: false,
});
const catalogModels = [
  ...buildCatalog((modelList as { data: OpenCodeModel[] }).data, new Map()).models,
  { ...otherModel('opencode', 'big-pickle', 'Big Pickle', 200_000), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, free: true },
  otherModel('opencode', 'kimi-k3.1-pro', 'Kimi K3.1 Pro', 1_048_576),
  otherModel('kimi-coding', 'kimi-for-coding', 'Kimi For Coding', 262_144),
  otherModel('kimi-coding', 'kimi-k3.1-pro', 'Kimi K3.1 Pro', 1_048_576),
  otherModel('zai', 'glm-5.3', 'GLM-5.3', 200_000),
  otherModel('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 1_000_000),
  otherModel('anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 1_000_000),
  otherModel('openrouter', 'moonshotai/kimi-k2.7-code', 'MoonshotAI: Kimi K2.7 Code', 262_144),
  otherModel('openrouter', 'anthropic/claude-haiku-5.5', 'Anthropic: Claude Haiku 5.5', 200_000),
  otherModel('openrouter', 'openai/gpt-6-luna', 'OpenAI: GPT-6 Luna', 400_000),
  otherModel('huggingface', 'moonshotai/Kimi-K2.7-Code', 'Kimi K2.7 Code', 262_144),
  otherModel('openai', 'gpt-6.2-sol', 'GPT-6.2 Sol', 400_000),
  otherModel('google', 'gemini-4-argon', 'Gemini 4 Argon', 1_048_576),
  otherModel('deepseek', 'deepseek-v4-pro', 'DeepSeek V4 Pro', 1_048_576),
  otherModel('together', 'moonshotai/Kimi-K3', 'Kimi K3', 262_144),
];
/** pi's models of the mock's llama.cpp router, and what its OpenAI-compatible server lists. */
const LLAMA_LIST: PiModelEntry[] = [
  { id: 'qwen4-35b-text-288k', name: 'qwen4-35b-text-288k', api: 'openai-completions', baseUrl: 'http://192.168.1.20:9931/v1', reasoning: true, thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: null, xhigh: 'xhigh' }, input: ['text'], contextWindow: 294912, maxTokens: 294912, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  { id: 'qwen4-35b-vision-96k', name: 'qwen4-35b-vision-96k', api: 'openai-completions', baseUrl: 'http://192.168.1.20:9931/v1', reasoning: false, input: ['text', 'image'], contextWindow: 98304, maxTokens: 98304, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
];
const COMPATIBLE_LIST = parseCompatibleList({ data: [
  { id: 'gemini-4-carbon', context_length: 1000000, model_spec: { maxCompletionTokens: 65536, capabilities: { supportsReasoning: true, reasoningEffortOptions: ['low', 'medium', 'high'], supportsVision: true } } },
  { id: 'llama-4-maverick', object: 'model' },
] });
const listed = new Map<string, ListedModel[]>(params.has('nokey') ? [] : [['custom-0a1b2c3d', COMPATIBLE_LIST]]);
let catalog: CatalogState = {
  ...(params.has('offline')
    ? { models: catalogModels, source: 'cache', fetchedAt: iso(60 * 26), error: { code: 'network', message: 'fetch failed: getaddrinfo ENOTFOUND opencode.ai' } }
    : { models: catalogModels, source: 'live', fetchedAt: iso(1), error: null }),
  llama: params.has('nokey') ? null : { baseUrl: 'http://192.168.1.20:9931', fetchedAt: iso(2), error: null },
  compatible: params.has('nokey') ? [] : [{ id: 'custom-0a1b2c3d', name: 'Venice', baseUrl: 'https://api.venice.ai/api/v1', settings: { models: { 'llama-4-maverick': { contextWindow: 256000 } } }, fetchedAt: iso(2), error: null }],
};
/** The catalog with the added providers' models rebuilt, as main's `ModelCatalog` does. */
function withAdded(next: Omit<CatalogState, 'models'>): CatalogState {
  const configs = addedConfigs(
    next.compatible.map((p) => ({ ...p, listed: listed.get(p.id) ?? [] })),
  );
  return { ...next, models: [...catalogModels, ...modelInfos(LLAMA_CPP, next.llama ? LLAMA_LIST : []), ...addedModelInfos(configs)] };
}

/** Runs main's own input checks, so the mock rejects what the app rejects. */
function checked<T>(clean: () => T): Result<T> {
  try {
    return ok(clean());
  } catch (error) {
    return fail('invalid-argument', errorMessage(error));
  }
}
catalog = withAdded(catalog);

let mcpServers: McpServerInfo[] = [
  { name: 'filesystem', enabled: true, command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '~/Documents'], env: [], headers: [] },
  { name: 'github', enabled: false, url: 'https://api.githubcopilot.com/mcp/', description: 'Issues, pull requests and code search', env: [], headers: ['Authorization'] },
];
let settings: AppSettings = { language: params.get('lang') === 'en' ? 'en' : 'ru', theme: THEMES.find((t) => t === params.get('theme')) ?? 'system', defaultModel: DEFAULT_MODEL, defaultEffort: DEFAULT_EFFORT, trust: {}, idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES, speechLanguage: 'auto', microphone: null, dictationKey: 'metaright' };
/** Bytes of the mock recording: three words a second of a fixed text, whatever is said. */
let spoken = 0;
const speechSoFar = () => ({ text: 'Добавь тест для страницы входа, потом запусти сборку и исправь ошибки.'.split(' ').slice(0, Math.floor(spoken / 64_000 * 3)).join(' '), detected: null });
/** Stands in for main's nativeTheme.themeSource, which the browser lacks. */
const applyTheme = () => { document.documentElement.style.colorScheme = settings.theme === 'system' ? '' : settings.theme; };
applyTheme();
let agent: AgentSettings = { ...AGENT_DEFAULTS };
const keys = new Map<string, { last4: string; savedAt: string }>(params.has('nokey') ? [] : [[OPENCODE_GO, { last4: 'a1b2', savedAt: iso(60 * 24 * 3) }], ['openrouter', { last4: 'or77', savedAt: iso(60 * 5) }]]);
const COMMANDS: PiSlashCommand[] = [
  { name: 'review', description: 'Review staged changes', source: 'prompt' },
  { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt' },
  { name: 'skill:release-notes', description: 'Write release notes from the git log', source: 'skill' },
];
const FILES = ['README.md', 'package.json', 'index.js', 'docs/', 'docs/testing.md', 'docs/usage.md', 'src/', 'src/notes.js', 'src/store.js', 'src/lib/', 'src/lib/format.js', 'test/', 'test/notes.test.js', '.gitignore'];

const events = new Emitter<EventMap>();
const emit: Emitter<EventMap>['emit'] = (name, payload) => events.emit(name, payload);

const sessions = new Map<string, MockSession>();
const textEntry = (parentId: string | null, role: 'user' | 'assistant', text: string, minutesAgo: number): SessionEntry => {
  const message: AgentMessage = role === 'user'
    ? { role, content: [{ type: 'text', text }], timestamp: Date.now() - minutesAgo * 60_000 }
    : { role, content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() - minutesAgo * 60_000 };
  return { type: 'message', id: entryId(), parentId, timestamp: iso(minutesAgo), message };
};
function addSession(o: { id?: string; title: string; cwd: string; kind?: 'project' | 'nofolder'; parentId?: string | null; minutesAgo: number; base?: SessionEntry[]; turns?: Array<[string, string]>; checkpoints?: CheckpointInfo[]; worktree?: string }): MockSession {
  const entries = [...(o.base ?? [])];
  let leaf = entries.length ? entries[entries.length - 1]!.id : null;
  for (const [u, a] of o.turns ?? []) {
    const ue = textEntry(leaf, 'user', u, o.minutesAgo + 1);
    const ae = textEntry(ue.id, 'assistant', a, o.minutesAgo);
    entries.push(ue, ae);
    leaf = ae.id;
  }
  const id = o.id ?? uuid();
  const firstUser = entries.find((e) => e.type === 'message' && (e as { message: AgentMessage }).message.role === 'user');
  const s: MockSession = {
    summary: {
      id, title: o.title, name: null, firstMessage: firstUser ? o.title : null, ...placeOf(o.cwd, o.worktree), sandbox: false, kind: o.kind ?? 'project', parentId: o.parentId ?? null,
      createdAt: iso(o.minutesAgo + 2), modifiedAt: iso(o.minutesAgo), messageCount: entries.filter((e) => e.type === 'message').length,
      model: parseModelRef(DEFAULT_MODEL), thinkingLevel: DEFAULT_EFFORT, persisted: true, status: 'stopped',
    },
    entries, leafId: leaf, model: DEFAULT_MODEL, level: DEFAULT_EFFORT, checkpoints: o.checkpoints ?? [], turns: 0, abort: null, queue: { steering: [], followUp: [] },
  };
  sessions.set(id, s);
  return s;
}

/** Demo of the subagent card: one finished background subagent and one still working. */
const SUB_SESSION = '01a2sub0-0000-7000-8000-000000000001';
const SUB_FILE = '/home/demo/.nullcode/sessions/01a2sub0-0000-7000-8000-000000000001/subagents/2026-11-28_sa-tests02.jsonl';
const subSnap = (id: string, toolCallId: string, description: string, status: SubagentSnapshot['status'], turns: number, activity: SubagentSnapshot['activity']): SubagentSnapshot => ({
  id, parentId: null, toolCallId, depth: 1, description, background: true, status, partial: false, file: SUB_FILE,
  model: DEFAULT_MODEL, thinking: 'medium', turns, usage: { input: 18_400 * turns, output: 900 * turns, cacheRead: 0, cacheWrite: 0, cost: 0.0042 * turns },
  activity, queued: [], startedAt: Date.now() - 240_000, runStartedAt: Date.now() - 240_000, endedAt: status === 'running' ? null : Date.now() - 60_000, error: null,
});
const SUB_SNAPS = [subSnap('sa-review1', 'call_sub_1', 'Ревью изменений в src/', 'idle', 4, null), subSnap('sa-tests02', 'call_sub_2', 'Прогнать тесты и найти падения', 'running', 2, { kind: 'running', tool: 'bash', count: 1, since: Date.now() - 20_000, args: { command: 'npm test -- --watch=false' } })];
const SUB_TASKS: Task[] = [
  { id: 1, subject: 'Ревью изменений в src/', status: 'completed', owner: 'sa-review1' },
  { id: 2, subject: 'Прогнать тесты и найти падения', status: 'in_progress', owner: 'sa-tests02' },
  { id: 3, subject: 'Исправить найденные ошибки', status: 'pending' },
  { id: 4, subject: 'Обновить CHANGELOG', status: 'pending' },
];
/** Demo of background tasks: a dev server that keeps printing, failed tests and a process left running. */
const PROC_DIR = `/home/demo/.nullcode/sessions/${SUB_SESSION}/processes`;
const procSnap = (id: string, command: string, o: Partial<ProcessSnapshot>): ProcessSnapshot => ({
  id, command, kind: 'bash', status: 'running', exitCode: null, stoppedBy: null, pid: 4242, log: `${PROC_DIR}/${id}.log`, subagent: null, toolCallId: `call_${id}`,
  startedAt: Date.now() - 300_000, endedAt: null, ...o,
});
const PROC_SNAPS: ProcessSnapshot[] = [
  procSnap('bg-dev1', 'npm run dev', {}),
  procSnap('bg-test2', 'npm test -- --reporter dot', { status: 'exited', exitCode: 1, pid: 4250, startedAt: Date.now() - 200_000, endedAt: Date.now() - 140_000 }),
  procSnap('bg-left3', 'python3 -m http.server 8000 >/dev/null 2>&1 &', { kind: 'left', log: null, pid: 4261, startedAt: Date.now() - 100_000 }),
  ...['tsc --noEmit', 'npm run lint', 'git fetch --all', 'npm run build', 'du -sh node_modules', 'npm audit', 'ls -R src | wc -l', 'npx prettier --check .', 'npm outdated', 'node scripts/seed.js'].map((command, i) => {
    const stopped = i === 3;
    return procSnap(`bg-old${i}`, command, { status: stopped ? 'stopped' : 'exited', stoppedBy: stopped ? 'user' : null, exitCode: stopped ? null : 0, startedAt: Date.now() - 900_000 + i * 20_000, endedAt: Date.now() - 890_000 + i * 25_000 });
  }),
];
const procLogs = new Map<string, string>([
  [`${PROC_DIR}/bg-dev1.log`, '\u001b[32m  VITE v6.3.1\u001b[0m  ready in 412 ms\n\n  ➜  Local:   http://localhost:5173/\n'],
  [`${PROC_DIR}/bg-test2.log`, 'running 48 tests\n' + '.'.repeat(46) + 'FF\n\n✗ store › saves notes (src/store.test.js:42)\n  expected 3, got 2\n✗ store › loads notes\n  ENOENT: notes.json\n\n46 passed, 2 failed\n'],
]);
let devLines = 0;
setInterval(() => {
  const file = `${PROC_DIR}/bg-dev1.log`;
  if (PROC_SNAPS[0]!.status === 'running') procLogs.set(file, `${procLogs.get(file)}${new Date().toLocaleTimeString()} [vite] hmr update /src/App.tsx (x${++devLines})\n`);
}, 2000);

function subagentDemo(): SessionEntry[] {
  const out: SessionEntry[] = [];
  const add = (message: AgentMessage | null, extra?: Record<string, unknown>) => {
    const e = { id: entryId(), parentId: out.at(-1)?.id ?? null, timestamp: iso(30), ...(message ? { type: 'message', message } : extra) } as SessionEntry;
    out.push(e);
  };
  const call = (id: string, description: string, prompt: string): AgentMessage => ({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'subagent', arguments: { description, prompt } }], stopReason: 'toolUse', timestamp: Date.now() });
  const result = (id: string, sa: string): AgentMessage => ({ role: 'toolResult', toolCallId: id, toolName: 'subagent', content: [{ type: 'text', text: `Started subagent ${sa} in the background.` }], details: { id: sa, file: SUB_FILE }, isError: false, timestamp: Date.now() } as AgentMessage);
  add({ role: 'user', content: [{ type: 'text', text: 'Проверь изменения перед релизом и прогони тесты.' }], timestamp: Date.now() });
  const subjects = SUB_TASKS.map((t) => t.subject);
  const created = addTasks(EMPTY_LIST, subjects);
  add({ role: 'assistant', content: [{ type: 'toolCall', id: 'call_tasks', name: 'task_create', arguments: { tasks: subjects } }], stopReason: 'toolUse', timestamp: Date.now() });
  if (created.ok) add({ role: 'toolResult', toolCallId: 'call_tasks', toolName: 'task_create', content: [{ type: 'text', text: formatTasks(created.created) }], details: { tasks: created.list.tasks }, isError: false, timestamp: Date.now() } as AgentMessage);
  add(call('call_sub_1', 'Ревью изменений в src/', 'Review the diff of src/ against main; list real bugs with file:line.'));
  add(result('call_sub_1', 'sa-review1'));
  add(call('call_sub_2', 'Прогнать тесты и найти падения', 'Run npm test; for each failure, find the cause.'));
  add(result('call_sub_2', 'sa-tests02'));
  add({ role: 'assistant', content: [{ type: 'text', text: 'Запустил двух субагентов: ревью и тесты. Сообщу, когда они закончат.' }], stopReason: 'stop', timestamp: Date.now() });
  add(null, { type: 'custom_message', customType: 'nc-subagent-result', display: true, details: { id: 'sa-review1', status: 'idle' }, content: '<subagent_result id="sa-review1" status="idle">\nНашёл одну ошибку:\n\n- `src/store.js:42`: `JSON.parse` без `try` — повреждённая строка роняет загрузку.\n</subagent_result>' });
  add({ role: 'assistant', content: [{ type: 'text', text: 'Ревью готово: одна ошибка в `src/store.js:42`. Тесты ещё идут.' }], stopReason: 'stop', timestamp: Date.now() });
  add({ role: 'assistant', content: [{ type: 'toolCall', id: 'call_bg-test2', name: 'bash', arguments: { command: 'npm test -- --reporter dot', background: true } }], stopReason: 'toolUse', timestamp: Date.now() });
  add({ role: 'toolResult', toolCallId: 'call_bg-test2', toolName: 'bash', content: [{ type: 'text', text: 'running 48 tests\n\nStill running in the background as bg-test2.' }], isError: false, timestamp: Date.now() } as AgentMessage);
  add(null, { type: 'custom_message', customType: 'nc-process-result', display: true, details: { id: 'bg-test2', status: 'exited', exitCode: 1, stoppedBy: null, command: 'npm test -- --reporter dot' }, content: '<background_result id="bg-test2">\nThe background command `npm test -- --reporter dot` exited with code 1.\nLast output:\n✗ store › saves notes (src/store.test.js:42)\n  expected 3, got 2\n\n46 passed, 2 failed\nFull output: ' + PROC_DIR + '/bg-test2.log\n</background_result>' });
  return out;
}
const SUB_CHILD: SessionEntry[] = [
  { type: 'message', id: 'c0000001', parentId: null, timestamp: iso(29), message: { role: 'user', content: [{ type: 'text', text: 'Run npm test; for each failure, find the cause.' }], timestamp: Date.now() } },
  { type: 'message', id: 'c0000002', parentId: 'c0000001', timestamp: iso(29), message: { role: 'assistant', content: [{ type: 'text', text: 'Запускаю тесты.' }, { type: 'toolCall', id: 'cc1', name: 'bash', arguments: { command: 'npm test' } }], stopReason: 'toolUse', timestamp: Date.now() } },
  { type: 'message', id: 'c0000003', parentId: 'c0000002', timestamp: iso(28), message: { role: 'toolResult', toolCallId: 'cc1', toolName: 'bash', content: [{ type: 'text', text: '✔ notes: add\n✖ store: load (2ms)\n  SyntaxError: Unexpected token' }], isError: false, timestamp: Date.now() } as AgentMessage },
];

/** A read picture (a 320×160 PNG sketch of a page) and a reply with links. */
const HERO_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAUAAAACgCAIAAADywSLLAAAB4ElEQVR42u3csQmAMBCG0YxjYZldHMU5bLKbZZpsYKGVAXtBsMjBgzfBz33tpWnOQFDJBCBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMCBgQMAgYEDAgIBBwICAAQEDAgYBAwMGfJ0HEJSAQcCAgAEBg4ABAQMCBgQMAgYEDAgYBAwIGBAwIGAQMCBgQMCAgEHAgIABAYOA/9Zaha9kKWAELGABI2ABg4AFjIARMAIWsIARsIBBwAJGwAIWMAIWsIARsIARMAJGwAIWMAIWMAhYwAgYASNgAQsYAQsYBOwnFggYEDAgYEDAIGBAwICAAQGDgAEBA0MFXMpGXPIQsAwEjIARMAJGwAIWsIARMAJGwAhYwAJGwAIWsIARMAJGwAhYwICAAQEDAgYBAwIGBAwCBgQMCBgQMAgYEDAgYEDAIGBAwICAQcCAgLt9XXg4NQQsYBCwgBGwgAWMgAUMAhYwAhawgBGwgAWMgAUMAhYwAhawgBGwgEHAAgYBCxgBC1jACFjAIGABI2ABCxgBC1jACFjAIGABI2ABCxgBCxgELGAELGABI2BAwICAQcCAgAEBAwIGAQMCBgQMAgYEDAgYEDAIGBAwIGBAwCBgQMCAgEHAgIABAQPvbmSGoAoC3PIJAAAAAElFTkSuQmCC';
const HERO: SessionEntry[] = [
  { type: 'message', id: 'h0000001', parentId: null, timestamp: iso(91), message: { role: 'user', content: [{ type: 'text', text: 'Посмотри макет design/hero.png и сверстай шапку.' }], timestamp: Date.now() } },
  { type: 'message', id: 'h0000002', parentId: 'h0000001', timestamp: iso(91), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'hc1', name: 'read', arguments: { path: '/home/demo/website/design/hero.png' } }], stopReason: 'toolUse', timestamp: Date.now() } },
  { type: 'message', id: 'h0000003', parentId: 'h0000002', timestamp: iso(91), message: { role: 'toolResult', toolCallId: 'hc1', toolName: 'read', content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', mimeType: 'image/png', data: HERO_PNG }], isError: false, timestamp: Date.now() } as AgentMessage },
  { type: 'message', id: 'h0000004', parentId: 'h0000003', timestamp: iso(90), message: { role: 'assistant', content: [{ type: 'text', text: 'На макете тёмная полоса меню, заголовок, подзаголовок и оранжевая кнопка. Сверстал шапку на [CSS Grid](https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_grid_layout); цвета взял с макета, контраст проверил на https://webaim.org/resources/contrastchecker/. Ссылка на файл [hero.html](src/hero.html) не открывается: это не веб-адрес.' }], stopReason: 'stop', timestamp: Date.now() } },
];

if (!params.has('empty')) {
  const rec = addSession({ id: REC.sessionId, title: REC.prompt, cwd: NOTES, minutesAgo: 12, base: REC.entries.entries, checkpoints: REC.checkpoints });
  rec.leafId = REC.entries.leafId;
  const upToUser = REC.entries.entries.slice(0, REC.entries.entries.findIndex((e) => e.type === 'message' && (e as { message: AgentMessage }).message.role === 'user'));
  const b1 = addSession({ title: 'Только README, без отдельного файла', cwd: NOTES, parentId: rec.summary.id, minutesAgo: 9, base: upToUser, turns: [['Добавь раздел о тестах прямо в README, без docs/testing.md.', 'Хорошо: раздел **Тесты** в README с `npm test` и запуском одного файла. Отдельный файл не создаю.']] });
  const b2 = addSession({ title: 'Таблица команд', cwd: NOTES, parentId: b1.summary.id, minutesAgo: 8, base: b1.entries, turns: [['Сделай таблицей: команда — что делает.', 'Сделал таблицу в README:\n\n| Команда | Что делает | Время |\n|:--|:--|--:|\n| `npm test` | Запускает все тесты | ~1 с |\n| `node --test test/notes.test.js` | Один файл тестов | 0,2 с |\n| `npm start` | Запускает CLI заметок | — |\n\nЧто осталось:\n\n- [x] таблица команд\n- [ ] пример вывода\n  - для `npm test`\n  - для одного файла\n- ~~отдельный docs/testing.md~~ не нужен']] });
  const b3 = addSession({ title: 'Английская версия', cwd: NOTES, parentId: b2.summary.id, minutesAgo: 7, base: b2.entries, turns: [['А теперь то же на английском.', 'Перевёл раздел; таблица осталась той же.']] });
  addSession({ title: 'Короче', cwd: NOTES, parentId: b3.summary.id, minutesAgo: 6, base: b3.entries, turns: [['Сократи до двух строк.', 'Оставил две строки: `npm test` и запуск одного файла.']] });
  addSession({ title: 'С примером вывода', cwd: NOTES, parentId: rec.summary.id, minutesAgo: 5, base: upToUser, turns: [['Покажи в гайде пример вывода тестов.', 'Добавил блок с выводом `node --test`: 1 тест, 1 прошёл.']] });
  addSession({ id: SUB_SESSION, title: 'Ревью перед релизом', cwd: NOTES, minutesAgo: 30, base: subagentDemo() });
  addSession({ title: 'Хранение заметок в JSONL', cwd: NOTES, minutesAgo: 60 * 5, turns: [['Как лучше хранить заметки: JSON или JSONL?', 'Для журнала, который только дописывается, удобнее **JSONL**: одна строка — одна заметка, запись без перечитывания файла.\n\n- дописывание: `fs.appendFile`\n- чтение: построчно\n- повреждённая строка портит одну заметку, а не весь файл']] });
  addSession({ title: 'Шапка по макету', cwd: SITE, minutesAgo: 90, base: HERO });
  addSession({ title: 'Форма обратной связи', cwd: SITE, minutesAgo: 60 * 2, worktree: 'feedback-form-3fa9c1', turns: [['Добавь форму обратной связи на страницу контактов.', 'Добавил форму в `contact.html` и закоммитил в ветку `nullcode/feedback-form-3fa9c1`.']] });
  addSession({ title: 'Тёмная тема для сайта', cwd: SITE, minutesAgo: 60 * 30, turns: [['Добавь тёмную тему через prefers-color-scheme.', 'Добавил переменные цветов в `:root` и переопределил их в `@media (prefers-color-scheme: dark)`.']] });
  addSession({ title: 'Что такое fork в pi', cwd: '/home/demo/.nullcode/nofolder/7c1e', kind: 'nofolder', minutesAgo: 60 * 24 * 3, turns: [['Чем fork отличается от clone в pi?', '`fork` копирует историю **до** выбранного сообщения пользователя, `clone` — всю ветку. Оба создают новый файл сессии со ссылкой `parentSession`.']] })
    ;
}

const projectInfo = (p: string): ProjectInfo => {
  const hasPiDir = p === SITE;
  const decision = settings.trust[p];
  return { path: p, name: p.split('/').pop() ?? p, exists: true, hasPiDir, trust: hasPiDir ? (decision ?? 'unset') : 'not-needed' };
};
/** notes is on main; website is on another branch; other folders are not repositories. */
const gitOf = (p: string): GitInfo => p === NOTES
  ? { root: NOTES, hasCommits: true, branch: 'main', defaultBranch: 'main' }
  : p === SITE ? { root: SITE, hasCommits: true, branch: 'redesign', defaultBranch: 'main' }
  : { root: null, hasCommits: false, branch: null, defaultBranch: null };
/** Where a session runs and is listed: in a worktree `name` of the project, like the main process (src/main/worktrees.ts). */
function placeOf(project: string, worktree?: string): Pick<SessionSummary, 'cwd' | 'project' | 'worktree'> {
  if (!worktree) return { cwd: project, project, worktree: null };
  const root = `/home/demo/.nullcode/worktrees/${worktree}`;
  return { cwd: root, project, worktree: { root, branch: WORKTREE_BRANCH_PREFIX + worktree } };
}
/** Folders picked in this run (the main process keeps them in memory too). */
let picked: string[] = [];
const projects = () => [...new Set([...picked, ...[...sessions.values()].filter((s) => s.summary.kind === 'project').map((s) => s.summary.project)])].map(projectInfo);

function piState(s: MockSession, streaming = false): PiState {
  const m = catalogModels.find((x) => x.ref === s.model) ?? catalogModels[0]!;
  return {
    model: { id: m.id, name: m.name, api: m.api, provider: m.provider, reasoning: m.reasoning, input: m.input, contextWindow: m.contextWindow, maxTokens: m.maxTokens },
    thinkingLevel: m.effortLevels.includes(s.level) ? s.level : m.effortLevels[m.effortLevels.length - 1] ?? 'off',
    isStreaming: streaming, isCompacting: false, steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time',
    sessionId: s.summary.id, autoCompactionEnabled: agent.compactionEnabled, messageCount: s.summary.messageCount, pendingMessageCount: 0,
  };
}
const opened = (s: MockSession) => ({ sessionId: s.summary.id, state: piState(s), entries: s.entries, leafId: s.leafId, queued: s.queue });
const setStatus = (s: MockSession, status: SessionSummary['status']) => {
  s.summary = { ...s.summary, status };
  emit('session.status', { sessionId: s.summary.id, status });
};
const setQueue = (s: MockSession, queue: PiQueue) => {
  s.queue = queue;
  emit('pi.event', { sessionId: s.summary.id, event: { type: 'queue_update', ...queue } });
};
const branchOf = (s: MockSession): SessionEntry[] => activeBranch(s.entries, s.leafId);
const textOf = (e: SessionEntry) => (e.type === 'message' ? messageText((e as { message: AgentMessage }).message.content) : '');
/**
 * Context tokens the way pi estimates them: the usage of the last counted assistant reply plus
 * about a token per 4 characters after it; null after a compaction until the next reply. Demo
 * sessions without usage start from a typical system prompt size.
 */
function branchContext(s: MockSession): number | null {
  let tokens: number | null = 2100;
  for (const e of branchOf(s)) {
    if (e.type === 'compaction') tokens = null;
    if (e.type !== 'message') continue;
    const m = (e as { message: AgentMessage }).message;
    const total = m.role === 'assistant' && m.stopReason !== 'error' && m.stopReason !== 'aborted' ? m.usage?.totalTokens ?? 0 : 0;
    if (total > 0) tokens = total;
    else if (tokens !== null && m.role !== 'system') tokens += Math.ceil(textOf(e).length / 4);
  }
  return tokens;
}
const roleOf = (e: SessionEntry | undefined) => (e?.type === 'message' ? (e as { message: AgentMessage }).message.role : null);

function statsOf(s: MockSession): PiSessionStats {
  const messages = s.entries.filter((e) => e.type === 'message').length;
  const tokens = branchContext(s);
  const window = piState(s).model?.contextWindow ?? 128000;
  return { sessionId: s.summary.id, userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: messages, tokens: { input: tokens ?? 0, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens ?? 0 }, cost: 0, contextUsage: { tokens, contextWindow: window, percent: tokens === null ? null : (tokens / window) * 100 } };
}
/** What the main process pushes after it refreshed pi's state (and, after a turn or compaction, the stats). */
const pushState = (s: MockSession) => emit('session.state', { sessionId: s.summary.id, state: piState(s) });
const pushStats = (s: MockSession) => emit('session.stats', { sessionId: s.summary.id, stats: statsOf(s) });

async function replay(s: MockSession, text: string): Promise<void> {
  const n = ++s.turns;
  const firstUserTs = (REC.events.find((e) => e.type === 'message_start' && (e as { message: AgentMessage }).message.role === 'user') as { message: { timestamp: number } }).message.timestamp;
  const shift = Date.now() - firstUserTs;
  // The recording starts from an empty session: grow its usage by the context this session already
  // has, so the context meter behaves as with a real provider (each request sees the whole history).
  const firstTotal = REC.entries.entries.map((e) => (e.type === 'message' ? (e as { message: AgentMessage }).message : null)).find((m) => m?.role === 'assistant')?.usage?.totalTokens ?? 0;
  const grow = Math.max(0, (branchContext(s) ?? 0) + Math.ceil(text.length / 4) - firstTotal);
  const revive = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/call_([a-z]+)_(\d+)/g, `call_$1_$2_r${n}${s.summary.id.slice(-4)}`), (k, v) => {
    if (k === 'timestamp' && typeof v === 'number') return v + shift;
    if (k === 'timestamp' && typeof v === 'string' && /^\d{4}-/.test(v)) return new Date(Date.parse(v) + shift).toISOString();
    if (k === 'text' && v === REC.prompt) return text;
    if ((k === 'totalTokens' || k === 'input') && typeof v === 'number' && v > 0) return v + grow;
    return v;
  }) as T;
  // The recording has each call's arguments in one delta; providers stream them in pieces.
  const events = revive(REC.events).flatMap((e): PiEvent[] => {
    if (e.type !== 'message_update' || e.assistantMessageEvent.type !== 'toolcall_delta') return [e];
    const ev = e.assistantMessageEvent;
    return (ev.delta.match(/[^]{1,24}/g) ?? []).map((delta) => ({ ...e, assistantMessageEvent: { ...ev, delta } }));
  });
  let stopped = false;
  s.abort = () => { stopped = true; };
  setStatus(s, 'streaming');
  if (/dialog/i.test(text)) {
    emit('pi.event', { sessionId: s.summary.id, event: { type: 'extension_ui_request', id: `ui-${n}`, method: 'select', title: 'Allow the agent to run npm install?', options: ['Allow', 'Block'] } });
    await sleep(400);
  }
  /** When each message was saved, by role: the replay is slower than the recording. */
  const savedAt = new Map<string, string[]>();
  /** Queued messages by the number of the model's reply they came before. */
  const delivered = new Map<number, AgentMessage[]>();
  let replies = 0;
  for (const event of events) {
    if (stopped) break;
    if (event.type === 'message_start' && event.message.role === 'assistant' && ++replies > 1 && s.queue.steering.length > 0) {
      const messages = s.queue.steering.map((content): AgentMessage => ({ role: 'user', content, timestamp: Date.now() }));
      setQueue(s, { ...s.queue, steering: [] });
      for (const message of messages) emit('pi.event', { sessionId: s.summary.id, event: { type: 'message_start', message } });
      delivered.set(replies, messages);
    }
    const ev = event as { type: string; assistantMessageEvent?: { type: string } };
    const delay = ev.type === 'message_update' ? (ev.assistantMessageEvent?.type.endsWith('_delta') ? 45 : 15) : ev.type === 'tool_execution_start' ? 500 : ev.type === 'message_start' ? 120 : 10;
    await sleep(delay);
    if (/fail/i.test(text) && ev.type === 'message_start' && (event as { message: AgentMessage }).message.role === 'assistant') {
      emit('pi.event', { sessionId: s.summary.id, event });
      await sleep(300);
      emit('pi.event', { sessionId: s.summary.id, event: { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401: {"message":"Invalid API key","type":"invalid_request_error"}' } } });
      break;
    }
    if (/crash/i.test(text) && ev.type === 'tool_execution_start') {
      setStatus(s, 'stopped');
      emit('pi.crashed', { sessionId: s.summary.id, code: null, signal: 'SIGKILL', stderr: '', working: true });
      s.abort = null;
      return;
    }
    if (ev.type === 'agent_settled') break;
    emit('pi.event', { sessionId: s.summary.id, event });
    if (ev.type === 'message_end') {
      const { role } = (event as { message: AgentMessage }).message;
      savedAt.set(role, [...(savedAt.get(role) ?? []), new Date().toISOString()]);
    }
    if (ev.type === 'message_start' && (event as { message: AgentMessage }).message.role === 'assistant') {
      const total = branchContext(s) ?? 0;
      emit('pi.event', { sessionId: s.summary.id, event: { type: 'progress', progress: { total } } });
      if (/prefill/i.test(text)) for (let part = 0; part <= 10 && !stopped; part++) {
        emit('pi.event', { sessionId: s.summary.id, event: { type: 'progress', progress: { total, cache: 0, processed: Math.round((total * part) / 10) } } });
        await sleep(700);
      }
    }
  }
  const recordedTurn = revive(REC.entries.entries.slice(REC.entries.entries.findIndex((e) => roleOf(e) === 'user')));
  const map = new Map<string, string>();
  let parent = s.leafId;
  const appended: SessionEntry[] = [];
  replies = 0;
  for (const e of recordedTurn) {
    if (stopped && appended.length > 0) break;
    if (roleOf(e) === 'assistant') for (const message of delivered.get(++replies) ?? []) {
      const id = entryId();
      appended.push({ type: 'message', id, parentId: parent, timestamp: new Date().toISOString(), message } as SessionEntry);
      // The recorded entries that follow hang on it.
      if (e.parentId) map.set(e.parentId, id);
      parent = id;
    }
    const id = entryId();
    map.set(e.id, id);
    const role = roleOf(e);
    appended.push({ ...e, timestamp: (role && savedAt.get(role)?.shift()) ?? e.timestamp, id, parentId: appended.length === 0 ? parent : (e.parentId ? map.get(e.parentId) ?? parent : parent) } as SessionEntry);
    parent = id;
  }
  s.entries = [...s.entries, ...appended];
  s.leafId = parent;
  if (!stopped && !/fail/i.test(text)) s.checkpoints = revive(REC.checkpoints).map((c) => ({ ...c, store: s.summary.id }));
  s.summary = { ...s.summary, persisted: true, title: s.summary.title || text, firstMessage: s.summary.firstMessage ?? text, messageCount: s.entries.filter((e) => e.type === 'message').length, modifiedAt: new Date().toISOString() };
  s.abort = null;
  emit('pi.event', { sessionId: s.summary.id, event: { type: 'agent_settled', aborted: stopped } });
  setStatus(s, 'idle');
  pushState(s);
  pushStats(s);
  emit('sessions.changed', {});
  const [next, ...rest] = [...s.queue.steering, ...s.queue.followUp];
  if (next === undefined || stopped) return;
  setQueue(s, { steering: [], followUp: rest });
  void replay(s, next);
}

function create(cwd: string, kind: 'project' | 'nofolder', choice: ModelChoice): MockSession {
  const s = addSession({ title: '', cwd, kind, minutesAgo: 0 });
  s.summary = { ...s.summary, persisted: false, firstMessage: null, status: 'idle' };
  s.model = choice.model ?? settings.defaultModel;
  s.level = choice.effort ?? settings.defaultEffort;
  return s;
}

type Handler<K extends CallName> = (arg: CallArg<K>) => Result<CallResult<K>> | Promise<Result<CallResult<K>>>;
const need = (id: string) => sessions.get(id);
/** Browser tabs by session: no pages in a plain browser, only the panel's state. */
const browsers = new Map<string, BrowserState>();
let mockTabSeq = 0;
function browserOf(sessionId: string): BrowserState {
  let b = browsers.get(sessionId);
  if (!b) browsers.set(sessionId, (b = { ...structuredClone(EMPTY_BROWSER_STATE), emulation: { ...DEFAULT_EMULATION } }));
  return b;
}
function mockTab(url: string): BrowserTabState {
  const host = url === 'about:blank' ? '' : new URL(url).host;
  return { id: `tab${++mockTabSeq}`, url, title: host ? `${host} — demo` : '', loading: false, canGoBack: false, canGoForward: false, failed: null };
}
function browserUpdate(sessionId: string, change: (b: BrowserState) => void): Result<BrowserState> {
  const b = browserOf(sessionId);
  change(b);
  const copy = structuredClone(b);
  emit('browser.state', { sessionId, state: copy, agentOpened: false });
  return ok(copy);
}

let updates: UpdateState = { step: 'idle', release: null, received: 0, total: 0, failed: null };
function setUpdates(patch: Partial<UpdateState>): void {
  updates = { ...updates, ...patch };
  emit('updates.state', updates);
}

const handlers: { [K in CallName]: Handler<K> } = {
  'system.info': () => ok({
    platform: 'darwin', arch: 'arm64', appVersion: '0.0.0 (mock)', piVersion: '1.6.0', versions: { electron: '45.5.0', chrome: '—', node: '—' }, dataDir: '/home/demo/.nullcode',
    gitBash: params.has('nobash') ? { status: 'missing', installUrl: GIT_FOR_WINDOWS_URL, searched: [] } : { status: 'not-needed' }, tools: { fd: true, rg: true },
  }),
  'system.revealDataFolder': () => ok(null),
  'system.openExternal': ({ url }) => {
    console.log(`[mock] open ${url}`);
    return ok(null);
  },
  'updates.state': () => ok(updates),
  'updates.check': async () => {
    setUpdates({ step: 'checking', failed: null });
    await sleep(500);
    if (params.has('offline')) setUpdates({ step: 'idle', failed: { during: 'check', error: { code: 'network', message: 'net::ERR_INTERNET_DISCONNECTED' } } });
    else if (params.has('uptodate')) setUpdates({ step: 'idle', release: { latest: '0.2.0', newer: false, publishedAt: '2026-11-29T03:59:47Z', assets: ['nullcode-0.2.0-mac-arm64.dmg'], installable: false } });
    else setUpdates({ step: 'idle', release: { latest: '0.4.0', newer: true, publishedAt: '2026-12-01T10:00:00Z', assets: ['nullcode-0.4.0-mac-arm64.dmg'], installable: !params.has('manualupdate') } });
    return ok(null);
  },
  'updates.install': async () => {
    const total = 166_747_599;
    setUpdates({ step: 'downloading', received: 0, total, failed: null });
    for (let part = 1; part <= 20; part++) {
      await sleep(200);
      if (updates.step !== 'downloading') return ok(null);
      setUpdates({ received: Math.round((total * part) / 20) });
    }
    setUpdates({ step: 'installing' });
    await sleep(1000);
    setUpdates({ step: 'ready', failed: { during: 'install', error: { code: 'internal', message: 'the mock cannot restart' } } });
    return ok(null);
  },
  'updates.cancel': () => {
    setUpdates({ step: 'idle' });
    return ok(null);
  },
  'clipboard.writeText': async ({ text }) => {
    try {
      await navigator.clipboard.writeText(text);
      return ok(null);
    } catch (error) {
      return fail('internal', `clipboard: ${errorMessage(error)}`);
    }
  },
  'sessions.list': () => ok({ sessions: [...sessions.values()].map((s) => s.summary).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)), projects: projects() }),
  'sessions.search': ({ query, limit }) => {
    const q = query.toLowerCase();
    const hits = [];
    for (const s of sessions.values()) {
      if (s.summary.title.toLowerCase().includes(q)) { hits.push({ sessionId: s.summary.id, title: s.summary.title, snippet: s.summary.title, field: 'title' as const }); continue; }
      for (const e of branchOf(s)) {
        const t = textOf(e);
        const at = t.toLowerCase().indexOf(q);
        if (at < 0) continue;
        hits.push({ sessionId: s.summary.id, title: s.summary.title, snippet: `${at > 40 ? '…' : ''}${t.slice(Math.max(0, at - 40), at + q.length + 100).replace(/\s+/g, ' ')}…`, field: 'text' as const });
        break;
      }
    }
    return ok(hits.slice(0, limit ?? 50));
  },
  'sessions.open': async ({ sessionId }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', `session ${sessionId} not found`);
    await sleep(150);
    if (s.summary.status === 'stopped') setStatus(s, 'idle');
    return ok(opened(s));
  },
  'sessions.create': async ({ projectPath, ...choice }) => {
    await sleep(200);
    return ok(opened(create(projectPath, 'project', choice)));
  },
  'sessions.createNoFolder': async (choice) => {
    await sleep(200);
    return ok(opened(create(`/home/demo/.nullcode/nofolder/${uuid().slice(-8)}`, 'nofolder', choice)));
  },
  'sessions.close': ({ sessionId }) => {
    const s = need(sessionId);
    if (s && !s.summary.persisted) sessions.delete(sessionId);
    return ok(null);
  },
  'sessions.rename': ({ sessionId, name }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    s.summary = { ...s.summary, name, title: name };
    emit('sessions.changed', {});
    return ok(null);
  },
  'sessions.delete': ({ sessionIds }) => {
    for (const id of sessionIds) sessions.delete(id);
    emit('sessions.changed', {});
    return ok(null);
  },
  'sessions.worktreeLoss': () => ok({ files: false, commits: false, unknown: false }),
  'sessions.fork': async ({ sessionId, entryId: target }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    const plan = planFork(s.entries, s.leafId, target);
    if (plan.mode === 'error') return fail(plan.error.code, plan.error.message);
    const branch = branchOf(s);
    const cut = plan.mode === 'fork' ? branch.findIndex((e) => e.id === plan.entryId) : branch.length;
    const prefill = plan.mode === 'fork' && plan.prefill ? textOf(branch[cut]!) : null;
    const mode = plan.mode;
    await sleep(200);
    const f = addSession({ title: s.summary.title, cwd: s.summary.project, ...(s.summary.worktree ? { worktree: s.summary.worktree.root.split('/').pop()! } : {}), kind: s.summary.kind, parentId: s.summary.id, minutesAgo: 0, base: branch.slice(0, cut), checkpoints: s.checkpoints });
    f.summary = { ...f.summary, status: 'idle', firstMessage: s.summary.firstMessage };
    emit('session.replaced', { previousId: s.summary.id, sessionId: f.summary.id, reason: mode });
    setStatus(s, 'stopped');
    pushState(f);
    return ok({ ...opened(f), mode, prefill, parentId: s.summary.id });
  },
  'sessions.entries': ({ sessionId, since }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    if (since === undefined) return ok({ entries: s.entries, leafId: s.leafId });
    const at = s.entries.findIndex((e) => e.id === since);
    return at < 0 ? fail('pi-error', `get_entries: Entry not found: ${since}`) : ok({ entries: s.entries.slice(at + 1), leafId: s.leafId });
  },
  'sessions.saved': ({ sessionId }) => {
    const s = need(sessionId);
    return ok({ entries: s?.entries ?? [], leafId: s?.leafId ?? null });
  },
  'turn.prompt': ({ sessionId, text, attachments, worktree, sandbox }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    const { provider } = parseModelRef(s.model);
    if (!isAddedProvider(provider) && !keys.has(keyOwner(provider))) return fail('no-api-key', `No API key for ${provider}`, { provider });
    if (s.abort) {
      setQueue(s, { ...s.queue, steering: [...s.queue.steering, text] });
      return ok({ disposition: 'queued' as const });
    }
    if (worktree && !s.summary.persisted && !s.summary.worktree && s.summary.kind === 'project' && canWorktree(gitOf(s.summary.project))) {
      s.summary = { ...s.summary, ...placeOf(s.summary.project, worktreeName(text, uuid().slice(-6))) };
    }
    if (!s.summary.persisted && sandbox) s.summary = { ...s.summary, sandbox: true };
    const blocks = (attachments ?? []).map((a) => (a.kind === 'file' ? fileBlock(`${s.summary.cwd}/${a.path}`, '…') : a.kind === 'chat' ? chatBlock(need(a.sessionId)?.summary.title ?? '', a.sessionId, '…') : fileBlock('/home/demo/Desktop/screenshot.png', null))).join('');
    void replay(s, blocks + text);
    return ok({ disposition: 'started' as const });
  },
  'turn.setQueueMode': async ({ sessionId, text, mode }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    await sleep(50);
    const moved = moveQueued(s.queue, text, mode);
    if (moved) setQueue(s, moved);
    return ok(null);
  },
  'turn.dequeue': async ({ sessionId, text, mode }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    await sleep(50);
    const next = dropQueued(s.queue, text, mode);
    if (next) setQueue(s, next);
    return ok({ removed: next !== null, error: null });
  },
  'turn.abort': ({ sessionId }) => {
    need(sessionId)?.abort?.();
    return ok(null);
  },
  'turn.compact': async ({ sessionId }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    emit('pi.event', { sessionId, event: { type: 'compaction_start', reason: 'manual' } });
    await sleep(900);
    const summary = '## Goal\nAdd a testing section to the README.\n\n## Done\n- `docs/testing.md` written\n- README links to it';
    emit('pi.event', { sessionId, event: { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary, firstKeptEntryId: s.leafId, tokensBefore: 8812, estimatedTokensAfter: 1904 } } });
    const e = { type: 'compaction', id: entryId(), parentId: s.leafId, timestamp: new Date().toISOString(), summary, firstKeptEntryId: s.leafId ?? '', tokensBefore: 8812 } as SessionEntry;
    s.entries = [...s.entries, e];
    s.leafId = e.id;
    pushStats(s);
    return ok(null);
  },
  'turn.setModel': ({ sessionId, model }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    s.model = model;
    pushState(s);
    return ok(piState(s));
  },
  'turn.setEffort': ({ sessionId, level }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    s.level = level;
    pushState(s);
    return ok(piState(s));
  },
  'turn.state': ({ sessionId }) => {
    const s = need(sessionId);
    return s ? ok(piState(s, !!s.abort)) : fail('not-found', 'no session');
  },
  'turn.stats': ({ sessionId }) => {
    const s = need(sessionId);
    return s ? ok(statsOf(s)) : fail('not-found', 'no session');
  },
  'turn.commands': () => ok(COMMANDS),
  'turn.respondUi': () => ok(null),
  'models.list': () => ok(catalog),
  'models.refresh': async () => {
    await sleep(500);
    return ok(catalog);
  },
  'llama.refresh': () => ok(catalog),
  'llama.load': () => ok(catalog),
  'llama.save': async ({ key, ...input }) => {
    await sleep(400);
    const clean = checked(() => cleanLlama(input));
    if (!clean.ok) return clean;
    if (key) keys.set(LLAMA_CPP, { last4: keyTail(key), savedAt: new Date().toISOString() });
    catalog = withAdded({ ...catalog, llama: { ...clean.value, fetchedAt: new Date().toISOString(), error: null } });
    emit('catalog.updated', catalog);
    return ok({ catalog, secrets: secretsStatus(), settings });
  },
  'llama.remove': () => {
    keys.delete(LLAMA_CPP);
    catalog = withAdded({ ...catalog, llama: null });
    return ok({ catalog, secrets: secretsStatus(), settings });
  },
  'compatible.save': async ({ id, key, ...input }) => {
    await sleep(400);
    const clean = checked(() => cleanCompatible(input));
    if (!clean.ok) return clean;
    const pid = id ?? `custom-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
    if (key) keys.set(pid, { last4: keyTail(key), savedAt: new Date().toISOString() });
    // The mock server answers only an address with "fail" in it with an error.
    const failed = input.baseUrl.includes('fail');
    if (!failed) listed.set(pid, COMPATIBLE_LIST);
    const entry = { id: pid, ...clean.value, settings: catalog.compatible.find((p) => p.id === id)?.settings ?? {}, fetchedAt: failed ? null : new Date().toISOString(), error: failed ? { code: 'network' as const, message: `${input.baseUrl}/models: HTTP 404` } : null };
    catalog = withAdded({ ...catalog, compatible: id ? catalog.compatible.map((p) => (p.id === id ? entry : p)) : [...catalog.compatible, entry] });
    emit('catalog.updated', catalog);
    return ok({ id: pid, catalog, secrets: secretsStatus(), settings });
  },
  'compatible.settings': ({ id, settings }) => {
    const clean = checked(() => cleanSettings(settings));
    if (!clean.ok) return clean;
    catalog = withAdded({ ...catalog, compatible: catalog.compatible.map((p) => (p.id === id ? { ...p, settings: clean.value } : p)) });
    return ok(catalog);
  },
  'compatible.remove': ({ id }) => {
    keys.delete(id);
    catalog = withAdded({ ...catalog, compatible: catalog.compatible.filter((p) => p.id !== id) });
    return ok({ catalog, secrets: secretsStatus(), settings });
  },
  'secrets.status': () => ok(secretsStatus()),
  'secrets.set': async ({ provider, key: value }) => {
    await sleep(200);
    keys.set(provider, { last4: keyTail(value), savedAt: new Date().toISOString() });
    return ok({ secrets: secretsStatus(), settings });
  },
  'secrets.remove': ({ provider }) => {
    keys.delete(provider);
    return ok(secretsStatus());
  },
  'mcp.list': () => ok(mcpServers),
  'mcp.import': ({ json }) => {
    try {
      const { servers, warnings } = parseMcpImport(json);
      const { next, added, replaced } = mergeServers(mcpServers, servers.map(({ env, headers, ...rest }): McpServerInfo => ({ ...rest, env: Object.keys(env), headers: Object.keys(headers) })));
      mcpServers = next;
      return ok({ added, replaced, warnings, servers: mcpServers });
    } catch (error) {
      return fail('invalid-argument', errorMessage(error));
    }
  },
  'mcp.setEnabled': ({ name, enabled }) => {
    mcpServers = mcpServers.map((s) => (s.name === name ? { ...s, enabled } : s));
    return ok(mcpServers);
  },
  'mcp.check': async ({ name }) => {
    await sleep(900);
    return ok(name === 'filesystem' ? { state: 'connected', tools: 11 } : { state: 'failed', error: 'spawn npx ENOENT' });
  },
  'mcp.remove': ({ name }) => {
    mcpServers = mcpServers.filter((s) => s.name !== name);
    return ok(mcpServers);
  },
  'settings.get': () => ok(settings),
  'settings.set': (patch) => {
    settings = { ...settings, ...patch } as AppSettings;
    applyTheme();
    return ok(settings);
  },
  'agentSettings.get': () => ok({ values: agent, defaults: AGENT_DEFAULTS }),
  'agentSettings.set': (patch) => {
    agent = { ...agent, ...patch } as AgentSettings;
    return ok({ values: agent, defaults: AGENT_DEFAULTS });
  },
  'agentSettings.reset': () => {
    agent = { ...AGENT_DEFAULTS };
    return ok({ values: agent, defaults: AGENT_DEFAULTS });
  },
  'projects.pick': () => {
    const p = '/home/demo/new-project';
    if (!picked.includes(p)) picked = [p, ...picked];
    return ok(projectInfo(p));
  },
  'projects.commands': () => ok(COMMANDS),
  'projects.setTrust': ({ path, trusted }) => {
    settings = { ...settings, trust: { ...settings.trust, [path]: trusted ? 'trusted' : 'denied' } };
    return ok(projectInfo(path));
  },
  'sandbox.status': () => ok({ docker: params.has('nodocker') ? 'stopped' as const : 'ready' as const, image: false }),
  'sandbox.reset': () => ok(null),
  'projects.git': ({ path }) => ok(gitOf(path)),
  'projects.openTerminal': ({ path }) => {
    console.log(`[mock] terminal in ${path}`);
    return ok(null);
  },
  'files.list': ({ query, limit }) => {
    // The candidates fd would find for src/main/files.ts (top level, folder children, or name matches anywhere), ranked the same way.
    const { dir, rest } = splitQuery(query ?? '');
    const candidates = FILES.filter((p) => (dir ? parentOf(p) === dir : rest ? true : parentOf(p) === '') && fuzzyMatch(lastSegment(p), rest)).map((p) => ({ path: p, dir: p.endsWith('/') }));
    return ok({ entries: rankEntries(candidates, rest, limit ?? 50), truncated: false });
  },
  'files.pickAttachments': () => ok({
    attachments: [{ token: '0b6e1c3a-6d1f-4c6e-9a51-2f0d7c9e1a11', name: 'screenshot.png', size: 48213, kind: 'image' as const, mimeType: 'image/png' }],
    rejected: params.has('reject') ? [{ name: 'archive.zip', reason: 'unsupported-file' as const }] : [],
  }),
  'files.addAttachments': ({ files }) => ok({ attachments: files.map((f) => ({ token: crypto.randomUUID(), name: f.name, size: f.data.byteLength, kind: /\.(png|jpe?g|gif|webp)$/i.test(f.name) ? 'image' as const : 'text' as const, mimeType: '' })), rejected: [] }),
  'files.discardAttachment': () => ok(null),
  'speech.start': () => {
    spoken = 0;
    return ok(null);
  },
  'speech.push': async ({ audio }) => {
    await sleep(150);
    spoken += audio.byteLength;
    return ok(speechSoFar());
  },
  'speech.finish': () => ok(speechSoFar()),
  'speech.cancel': () => ok(null),
  'checkpoints.revert': ({ sessionId, checkpointIds, force }) => {
    const s = need(sessionId);
    if (!s) return fail('not-found', 'nothing to revert');
    if (params.has('conflict') && !force) return ok({ conflicts: checkpointIds });
    s.checkpoints = s.checkpoints.map((c) => (checkpointIds.includes(c.id) ? { ...c, reverted: true } : c));
    return ok({ conflicts: [] });
  },
  'changes.list': async ({ sessionId, scope, ref }) => {
    await sleep(120);
    const s = need(sessionId);
    if (!s) return fail('not-found', 'no session');
    if (scope === 'session' || s.summary.kind === 'nofolder') return ok(mockSessionChanges(s.summary.cwd, s.checkpoints, (id) => REC.contents[recordedId(id)]?.text ?? null, written));
    return ok(mockGitChanges(s.summary.cwd, scope, ref));
  },
  'changes.refs': async () => {
    await sleep(200);
    return ok(mockRefs());
  },
  'changes.text': ({ sessionId, scope, id }) => {
    const cp = scope === 'session' ? need(sessionId)?.checkpoints.find((c) => c.path === id) : undefined;
    return ok(cp ? written(cp, REC.contents[recordedId(cp.id)]?.text ?? null) : mockText(id));
  },
  'changes.reveal': ({ file }) => {
    console.log(`[mock] reveal ${file}`);
    return ok(null);
  },
  'changes.open': ({ file }) => {
    console.log(`[mock] open ${file}`);
    return ok(null);
  },
  // Only the demo session has subagents; writing to one is not simulated.
  'subagents.list': ({ sessionId }) => ok(sessionId === SUB_SESSION ? SUB_SNAPS : []),
  'subagents.stop': ({ id }) => {
    const snap = SUB_SNAPS.find((x) => x.id === id);
    if (!snap) return fail('not-found', 'no subagent');
    Object.assign(snap, { status: 'stopped', activity: null, endedAt: Date.now() });
    return ok(snap);
  },
  'subagents.send': () => fail('not-found', 'the mock does not run subagents'),
  'processes.list': ({ sessionId }) => ok(sessionId === SUB_SESSION ? PROC_SNAPS : []),
  'processes.stop': ({ id }) => {
    const snap = PROC_SNAPS.find((x) => x.id === id);
    if (!snap) return fail('not-found', 'no process');
    Object.assign(snap, { status: 'stopped', stoppedBy: 'user', endedAt: Date.now() });
    return ok(snap);
  },
  'processes.output': ({ file, from }) => {
    const bytes = new TextEncoder().encode(procLogs.get(file) ?? '');
    const start = Math.min(from ?? 0, bytes.length);
    return ok({ text: new TextDecoder().decode(bytes.subarray(start)), from: start, next: bytes.length });
  },
  'tasks.list': ({ sessionId }) => ok(sessionId === SUB_SESSION ? SUB_TASKS : []),
  'subagents.entries': ({ file, from }) => (file === SUB_FILE ? ok({ entries: from ? [] : SUB_CHILD, next: 1 }) : fail('not-found', 'no subagent')),

  'browser.state': ({ sessionId }) => ok(structuredClone(browserOf(sessionId))),
  'browser.openTab': ({ sessionId, url }) => {
    const target = url ? normalizeAddress(url) : 'about:blank';
    if (!target) return fail('invalid-argument', 'not a web address');
    return browserUpdate(sessionId, (b) => {
      const tab = mockTab(target);
      b.tabs.push(tab);
      b.activeTabId = tab.id;
    });
  },
  'browser.closeTab': ({ sessionId, tabId }) => browserUpdate(sessionId, (b) => {
    const at = b.tabs.findIndex((t) => t.id === tabId);
    b.tabs = b.tabs.filter((t) => t.id !== tabId);
    if (b.agentTabId === tabId) b.agentTabId = null;
    if (b.activeTabId === tabId) b.activeTabId = b.tabs[Math.min(at, b.tabs.length - 1)]?.id ?? null;
  }),
  'browser.selectTab': ({ sessionId, tabId }) => browserUpdate(sessionId, (b) => { b.activeTabId = tabId; }),
  'browser.navigate': ({ sessionId, tabId, target }) => {
    if (isHistoryTarget(target) || target === 'stop') return ok(structuredClone(browserOf(sessionId)));
    const url = normalizeAddress(target);
    if (!url) return fail('invalid-argument', 'not a web address');
    return browserUpdate(sessionId, (b) => {
      const tab = b.tabs.find((t) => t.id === tabId);
      if (tab) Object.assign(tab, mockTab(url), { id: tab.id, canGoBack: true });
    });
  },
  'browser.setView': () => ok(null),
  'browser.emulate': ({ sessionId, emulation }) => browserUpdate(sessionId, (b) => { b.emulation = emulation; }),
  'browser.pick': ({ sessionId, on }) => {
    if (on) setTimeout(() => {
      // The mock "picks" an element a moment later, as a click in the page would.
      if (!browserOf(sessionId).picking) return;
      emit('browser.picked', { sessionId, element: { token: crypto.randomUUID(), label: 'button.login-btn', url: browserOf(sessionId).tabs[0]?.url ?? '' } });
    }, 1200);
    return browserUpdate(sessionId, (b) => { b.picking = on && b.tabs.length > 0; });
  },
  'browser.dialog': ({ sessionId }) => browserUpdate(sessionId, (b) => { b.dialog = null; }),
  'browser.removeMocks': ({ sessionId, pattern }) => browserUpdate(sessionId, (b) => { b.mocks = pattern ? b.mocks.filter((m) => m.pattern !== pattern) : []; }),
  'browser.openExternal': () => ok(null),
  'browser.devtools': () => ok(null),
  'browser.clearData': () => ok(null),
  'browser.discardElement': () => ok(null),
};

// The demo session with subagents also has an agent's tab with a mock and a dialog.
{
  const b = browserOf(SUB_SESSION);
  const tab = mockTab('http://localhost:5173/login');
  b.tabs.push(tab, mockTab('https://vite.dev/guide/'));
  b.activeTabId = tab.id;
  b.agentTabId = tab.id;
  b.mocks = [{ pattern: '*/api/orders*', status: 500, body: '{"error":"boom"}', contentType: 'application/json', headers: {}, delayMs: 0, abort: false }];
  b.dialog = { type: 'confirm', origin: 'http://localhost:5173', message: 'Delete this order?', defaultPrompt: '' };
}

function secretsStatus(): SecretsStatus {
  return {
    backend: 'keychain', encryptionAvailable: true, weak: false, hasKey: KEY_OWNERS.some((p) => keys.has(p.id)),
    providers: KEY_OWNERS.map((p) => {
      const saved = keys.get(p.id);
      return { id: p.id, name: keyName(p.id), configured: !!saved, last4: saved?.last4 ?? null };
    }),
    added: Object.fromEntries([...keys].filter(([id]) => isAddedProvider(id))),
  };
}

export function installMockBridge(): void {
  const bridge: NullcodeBridge = {
    ready: (payload) => { console.log(`[mock] ready in ${Math.round(payload.elapsedMs)} ms`); },
    call: (async (name: CallName, arg?: unknown) => {
      const handler = handlers[name] as ((a: unknown) => Result<unknown> | Promise<Result<unknown>>) | undefined;
      if (!handler) throw new Error(`unknown call ${name}`);
      await new Promise((r) => setTimeout(r, 15));
      return handler(arg ?? {});
    }) as NullcodeBridge['call'],
    on: (name, listener) => events.on(name, listener),
  };
  Object.defineProperty(window, 'nullcode', { value: bridge, configurable: false });
}
