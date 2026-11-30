/**
 * The bridge API between renderer and main process: every call with its argument and result, and
 * every event the main process pushes. Calls go through `window.nullcode.call(name, arg)` and
 * resolve to `Result<T>` (src/shared/errors.ts); events arrive through `window.nullcode.on(name, fn)`.
 * Channel names live in src/shared/ipc.ts.
 */
import type { BrowserState, Emulation, PickedElement, Rect } from './browser.ts';
import type { CheckpointInfo } from './checkpoints.ts';
import type { AppError, Result } from './errors.ts';
import type { PiEvent, PiSessionStats, PiSlashCommand, PiState, SessionEntry, ThinkingLevel } from './pi-types.ts';
import { REPO_URL } from './release.ts';
import { DEFAULT_SUBAGENT_DEPTH, type SubagentSnapshot } from './subagents.ts';
import type { Task } from './tasks.ts';
import type { GitInfo, SessionWorktree } from './worktrees.ts';

/** Where Git for Windows is downloaded (the Windows agent's bash is Git Bash). */
export const GIT_FOR_WINDOWS_URL = 'https://git-scm.com/download/win';
/** Page of the latest release, where the user downloads a new version by hand. */
export const LATEST_RELEASE_PAGE = `${REPO_URL}/releases/latest`;
/** The only URLs `system.openExternal` opens. */
export const EXTERNAL_URLS = [GIT_FOR_WINDOWS_URL, LATEST_RELEASE_PAGE] as const;

/** OpenCode Go (a subscription): its model list is fetched from OpenCode (src/main/catalog/). */
export const OPENCODE_GO = 'opencode-go';

/** A provider nullcode offers. */
export interface ProviderDef {
  id: string;
  name: string;
  /** Environment variable pi reads the key from (pi-ai `env-api-keys.js`). */
  env: string;
  /** pi's default model of the provider (`defaultModelPerProvider`, core/model-resolver.js). */
  defaultModel: string;
}

/**
 * Providers nullcode offers, in picker order; test/catalog.test.ts compares `env` and
 * `defaultModel` with pi.
 */
export const PROVIDERS: ReadonlyArray<ProviderDef> = [
  { id: OPENCODE_GO, name: 'OpenCode Go', env: 'OPENCODE_API_KEY', defaultModel: 'kimi-k3.1-pro' },
  { id: 'opencode', name: 'OpenCode Zen', env: 'OPENCODE_API_KEY', defaultModel: 'kimi-k2.7-code' },
  { id: 'kimi-coding', name: 'Kimi Code', env: 'KIMI_API_KEY', defaultModel: 'kimi-for-coding' },
  { id: 'zai', name: 'Z.ai Coding Plan', env: 'ZAI_API_KEY', defaultModel: 'glm-5.3' },
  { id: 'anthropic', name: 'Anthropic', env: 'ANTHROPIC_API_KEY', defaultModel: 'claude-opus-5-5' },
  { id: 'openrouter', name: 'OpenRouter', env: 'OPENROUTER_API_KEY', defaultModel: 'moonshotai/kimi-k2.7-code' },
  { id: 'huggingface', name: 'Hugging Face', env: 'HF_TOKEN', defaultModel: 'moonshotai/Kimi-K2.7-Code' },
];

/** The `PROVIDERS` entry of an id, if nullcode offers that provider. */
export function providerById(id: string): ProviderDef | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/**
 * The provider whose saved key a provider uses: the first one reading the same variable (one
 * OpenCode account key serves Go and Zen). Unknown ids own themselves.
 */
export function keyOwner(id: string): string {
  const env = providerById(id)?.env;
  return PROVIDERS.find((p) => p.env === env)?.id ?? id;
}

/** Providers that own a key (Settings → Providers rows and secrets.json entries). */
export const KEY_OWNERS: ReadonlyArray<ProviderDef> = PROVIDERS.filter((p) => keyOwner(p.id) === p.id);

/** Whether an id owns a key (a known provider that is its own `keyOwner`). */
export function ownsKey(id: string): boolean {
  return KEY_OWNERS.some((p) => p.id === id);
}

/** Name of a key row: every provider the key serves ("OpenCode Go · OpenCode Zen"). */
export function keyName(ownerId: string): string {
  return PROVIDERS.filter((p) => keyOwner(p.id) === ownerId).map((p) => p.name).join(' · ');
}

/** Display name of a provider id. */
export function providerName(id: string): string {
  return providerById(id)?.name ?? id;
}

/**
 * A model reference `<provider>/<model id>`, the form of `--model` without the effort suffix. Ids
 * may contain `/` and `:` and start with `~` (OpenRouter `anthropic/claude-x`, `...:free`,
 * `~openai/gpt-latest`); provider ids never contain `/`.
 */
export const MODEL_REF = /^[a-z0-9][a-z0-9-]{0,39}\/~?[A-Za-z0-9][A-Za-z0-9._:/~-]{0,199}$/;

/** Builds a model reference. */
export function modelRef(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/**
 * Splits a model reference at its first `/`.
 * @param ref `provider/id`; without a `/` the provider is `''` (no provider offers it).
 * @returns Provider and id.
 */
export function parseModelRef(ref: string): { provider: string; id: string } {
  const slash = ref.indexOf('/');
  return slash < 0 ? { provider: '', id: ref } : { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

/** Default model of new sessions: OpenCode Go's default. */
export const DEFAULT_MODEL = modelRef(OPENCODE_GO, PROVIDERS[0]!.defaultModel);
/** Default effort of new sessions (pi clamps it to the model's levels). */
export const DEFAULT_EFFORT: ThinkingLevel = 'high';

/** UI languages. */
export const LANGUAGES = ['ru', 'en'] as const;
/** One UI language. */
export type Language = (typeof LANGUAGES)[number];

/** Color themes; `system` follows the OS. */
export const THEMES = ['system', 'light', 'dark'] as const;
/** One color theme. */
export type Theme = (typeof THEMES)[number];
/** `--bg` of each theme (styles.css): the window's color before the page paints, and what e2e expects. */
export const PAGE_BG = { light: '#f8f7f2', dark: '#1a1a17' } as const;

/** Idle-stop choices of Settings → General, in minutes; 0 means never (src/main/sessions/idle.ts). */
export const IDLE_STOP_CHOICES = [5, 15, 30, 60, 0] as const;
/** Default idle-stop timeout in minutes. */
export const DEFAULT_IDLE_STOP_MINUTES = 15;

/** Values of the Agent setting `codemode`. */
export const CODEMODES = ['on', 'only', 'off'] as const;

/** Longest text `clipboard.writeText` accepts (characters). */
export const CLIPBOARD_MAX_CHARS = 4 * 1024 * 1024;

/** Git Bash on Windows; other platforms need none. */
export type GitBashStatus =
  | { status: 'not-needed' }
  | { status: 'found'; path: string }
  | { status: 'missing'; installUrl: string; searched: string[] };

/** Facts about the running app (Settings, About, error states). */
export interface SystemInfo {
  platform: string;
  arch: string;
  appVersion: string;
  piVersion: string;
  versions: { electron: string; chrome: string; node: string };
  /** userData: every file the app writes lives here. */
  dataDir: string;
  gitBash: GitBashStatus;
  /** Whether the bundled fd and rg were found (`scripts/fetch-tools.mjs`). */
  tools: { fd: boolean; rg: boolean };
}

/** Result of `updates.check`. */
export interface UpdateCheck {
  /** Version of the latest published release. */
  latest: string;
  /** Whether `latest` is newer than the running app's version. */
  newer: boolean;
  publishedAt: string | null;
  /** This platform's files in that release (src/shared/release.ts), the one to suggest first; [] when it has none. */
  assets: string[];
}

/** Run state of a session's pi process. */
export type SessionRunStatus = 'stopped' | 'starting' | 'idle' | 'streaming';

/** One session for the sidebar, search and "@" chats. */
export interface SessionSummary {
  id: string;
  /** Session name, else the first user message (trimmed), else "". */
  title: string;
  name: string | null;
  firstMessage: string | null;
  /** Working directory from the session header. */
  cwd: string;
  /** Folder the sidebar groups the session under: `cwd`, or for a worktree session the project folder it was made from. */
  project: string;
  /** The session works in its own git worktree of `project`. */
  worktree: SessionWorktree | null;
  /** `project`: cwd is a project folder; `chat`: a folderless chat (cwd under userData/justchats). */
  kind: 'project' | 'chat';
  /** Session this one was forked or cloned from (null when the parent is unknown or deleted). */
  parentId: string | null;
  createdAt: string;
  /** Latest user or assistant message time, else header time. */
  modifiedAt: string;
  /** User and assistant messages. */
  messageCount: number;
  /** Last model and effort recorded in the file. */
  model: { provider: string; id: string } | null;
  thinkingLevel: ThinkingLevel | null;
  /** False while a new session has no user message yet (pi writes the file only then). */
  persisted: boolean;
  status: SessionRunStatus;
}

/** A project folder. */
export interface ProjectInfo {
  path: string;
  /** Folder name for display. */
  name: string;
  exists: boolean;
  /** The folder has `.pi/` (project prompts, skills, extensions, settings) and needs a trust decision. */
  hasPiDir: boolean;
  /** `not-needed` without `.pi/`; `unset` means pi ignores `.pi/` until the user decides. */
  trust: 'trusted' | 'denied' | 'unset' | 'not-needed';
}

/** One model for the pickers. */
export interface ModelInfo {
  /** `provider/id` (`modelRef`): how settings and calls name the model. */
  ref: string;
  id: string;
  name: string;
  provider: string;
  /** pi API (`openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`). */
  api: string;
  reasoning: boolean;
  /** Effort levels pi accepts for this model, lowest first (`off` when not reasoning). */
  effortLevels: ThinkingLevel[];
  /** The catalog's default effort, when it names one. */
  defaultEffort: ThinkingLevel | null;
  contextWindow: number;
  maxTokens: number;
  input: Array<'text' | 'image'>;
  /** USD per million tokens. */
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  free: boolean;
}

/** The model list and where it came from. */
export interface CatalogState {
  models: ModelInfo[];
  /** `live`: fetched now; `cache`: last successful fetch; `builtin`: pi's bundled list (never fetched). */
  source: 'live' | 'cache' | 'builtin';
  fetchedAt: string | null;
  /** Why the last fetch failed, if it did. */
  error: AppError | null;
}

/** Key storage backend as Electron safeStorage reports it. `basic_text` (Linux without a keyring) is nearly plain text. */
export type SecretBackend = 'keychain' | 'dpapi' | 'libsecret' | 'kwallet' | 'basic_text' | 'unknown';

/** Key state of one provider; the key itself never leaves the main process. */
export interface ProviderKeyStatus {
  id: string;
  name: string;
  /** Environment variable pi reads. */
  env: string;
  configured: boolean;
  last4: string | null;
  savedAt: string | null;
}

/** Secret store status for Settings → Providers. */
export interface SecretsStatus {
  backend: SecretBackend;
  encryptionAvailable: boolean;
  /** True for `basic_text`: warn the user. */
  weak: boolean;
  /** Whether any provider has a key (saved or from the app's environment). */
  hasKey: boolean;
  providers: ProviderKeyStatus[];
}

/** App settings (userData/settings.json). Panel widths are renderer-local and not stored here. */
export interface AppSettings {
  language: Language;
  theme: Theme;
  /** `provider/id` (`modelRef`). */
  defaultModel: string;
  defaultEffort: ThinkingLevel;
  /** Trust decisions for projects with `.pi/`. */
  trust: Record<string, 'trusted' | 'denied'>;
  /** Stop a pi process after this many idle minutes (one of `IDLE_STOP_CHOICES`); 0 = never. */
  idleStopMinutes: number;
}

/** The app settings `settings.set` changes. */
export type SettingsPatch = Partial<Pick<AppSettings, 'language' | 'theme' | 'defaultModel' | 'defaultEffort' | 'idleStopMinutes'>>;

/** pi settings of the Agent section (written to `<agent dir>/settings.json`). */
export interface AgentSettings {
  /** `compaction.enabled` */
  compactionEnabled: boolean;
  /** `compaction.keepRecentTokens` */
  keepRecentTokens: number;
  /** `compaction.reserveTokens` */
  reserveTokens: number;
  /** `retry.enabled` */
  retryEnabled: boolean;
  /** `retry.maxRetries` */
  maxRetries: number;
  /** `retry.baseDelayMs` */
  baseDelayMs: number;
  /** `shellPath`; empty uses pi's default (on Windows the detected Git Bash). */
  shellPath: string;
  /** `enableSkillCommands` */
  skillCommands: boolean;
  /** `codemode.mode`, plus `off` = codemode not loaded. */
  codemode: (typeof CODEMODES)[number];
  /** nullcode's own: how deep subagents may nest (`NULLCODE_SUBAGENT_DEPTH`); 0 = no subagents, 1 = subagents cannot start their own. */
  subagentDepth: number;
  /** nullcode's own: the tools `web_search` and `web_fetch` (pi-extensions/web.ts, `NULLCODE_WEB`), in projects and chats. */
  webTools: boolean;
  /** nullcode's own: the `browser_*` tools of the built-in browser (pi-extensions/browser.ts, `NULLCODE_BROWSER`), in projects. */
  browserTools: boolean;
}

/** pi 1.6.0 defaults of the Agent keys, and nullcode's defaults for `subagentDepth`, `webTools` and `browserTools` (core/settings-defaults.js; test/stores.test.ts compares them). */
export const AGENT_DEFAULTS: Readonly<AgentSettings> = Object.freeze({
  compactionEnabled: true,
  keepRecentTokens: 20000,
  reserveTokens: 16384,
  retryEnabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
  shellPath: '',
  skillCommands: true,
  codemode: 'on',
  subagentDepth: DEFAULT_SUBAGENT_DEPTH,
  webTools: true,
  browserTools: true,
});

/** A file picked with the "+" dialog; content stays in the main process until the prompt. */
export interface AttachmentInfo {
  /** Opaque handle for `turn.prompt`. */
  token: string;
  name: string;
  size: number;
  kind: 'image' | 'text';
  mimeType: string;
}

/** Context attached to a prompt. */
export type PromptAttachment =
  /** A file from the "+" dialog. */
  | { kind: 'upload'; token: string }
  /** A project file or folder from "@" (path relative to the session cwd, `/` separators). */
  | { kind: 'file'; path: string }
  /** Another session's transcript from "@". */
  | { kind: 'chat'; sessionId: string }
  /** An element picked in the built-in browser, with the user's note about it. */
  | { kind: 'element'; token: string; comment?: string };

/** One "@" completion. */
export interface FileEntry {
  /** Relative to the project folder, `/` separators; directories end with `/`. */
  path: string;
  dir: boolean;
}

/** One ⌘K search result. */
export interface SearchHit {
  sessionId: string;
  title: string;
  /** Text around the first match (or the title). */
  snippet: string;
  field: 'title' | 'text';
}

/** What `sessions.open` and `sessions.create*` return. */
export interface OpenedSession {
  sessionId: string;
  state: PiState;
  /** All entries (all branches, append order); `leafId` ends the active branch. */
  entries: SessionEntry[];
  leafId: string | null;
}

/** Result of a revert. */
export interface RevertResult {
  checkpoint: CheckpointInfo;
  restored: 'written' | 'deleted';
}

/** Old content of a checkpoint for the diff view. */
export interface CheckpointContent {
  /** UTF-8 text, or null for binary or missing content. */
  text: string | null;
  binary: boolean;
  size: number;
  existed: boolean;
}

/** Every bridge call: argument and result types. `undefined` means no argument. */
export interface CallMap {
  'system.info': { arg: undefined; result: SystemInfo };
  'system.revealDataFolder': { arg: undefined; result: null };
  /** Opens one of `EXTERNAL_URLS` in the default browser; any other URL is rejected. */
  'system.openExternal': { arg: { url: string }; result: null };
  /** Asks GitHub for the latest release (the app's only update request; never automatic). */
  'updates.check': { arg: undefined; result: UpdateCheck };
  /** Writes text to the system clipboard (the renderer has no clipboard permission). */
  'clipboard.writeText': { arg: { text: string }; result: null };

  'sessions.list': { arg: undefined; result: { sessions: SessionSummary[]; projects: ProjectInfo[] } };
  'sessions.search': { arg: { query: string; limit?: number }; result: SearchHit[] };
  'sessions.open': { arg: { sessionId: string }; result: OpenedSession };
  'sessions.create': { arg: { projectPath: string; model?: string; effort?: ThinkingLevel }; result: OpenedSession };
  'sessions.createChat': { arg: { model?: string; effort?: ThinkingLevel }; result: OpenedSession };
  'sessions.close': { arg: { sessionId: string }; result: null };
  'sessions.rename': { arg: { sessionId: string; name: string }; result: null };
  /** Stops the sessions and deletes their files (and a folderless chat's folder) for good. */
  'sessions.delete': { arg: { sessionIds: string[] }; result: null };
  /** Branch from a message: fork at a user message; under an assistant reply fork at the next user message, or clone when it is the last. */
  'sessions.fork': { arg: { sessionId: string; entryId: string }; result: OpenedSession & { mode: 'fork' | 'clone'; prefill: string | null; parentId: string } };
  /** Entries in append order; with `since`, only those appended after that entry (`not-found` when pi does not know it). */
  'sessions.entries': { arg: { sessionId: string; since?: string }; result: { entries: SessionEntry[]; leafId: string | null } };

  /**
   * Sends a prompt; while pi streams the main process queues it as a follow-up. `worktree` is the
   * composer's checkbox: the first prompt of a project session moves it into its own worktree
   * when `wantsWorktree` (src/shared/worktrees.ts) says so.
   */
  'turn.prompt': { arg: { sessionId: string; text: string; attachments?: PromptAttachment[]; worktree?: boolean }; result: { disposition: 'started' | 'queued' | 'handled' } };
  'turn.abort': { arg: { sessionId: string }; result: null };
  'turn.compact': { arg: { sessionId: string; instructions?: string }; result: null };
  'turn.setModel': { arg: { sessionId: string; model: string }; result: PiState };
  'turn.setEffort': { arg: { sessionId: string; level: ThinkingLevel }; result: PiState };
  'turn.state': { arg: { sessionId: string }; result: PiState };
  'turn.stats': { arg: { sessionId: string }; result: PiSessionStats };
  /** Slash commands: pi prompt templates ("команды"), skills and extension commands (internal `nc-*` removed). */
  'turn.commands': { arg: { sessionId: string }; result: PiSlashCommand[] };
  'turn.respondUi': { arg: { sessionId: string; id: string; value?: string; confirmed?: boolean; cancelled?: boolean }; result: null };

  'models.list': { arg: undefined; result: CatalogState };
  'models.refresh': { arg: undefined; result: CatalogState };

  'secrets.status': { arg: undefined; result: SecretsStatus };
  'secrets.set': { arg: { provider: string; key: string }; result: SecretsStatus };
  'secrets.remove': { arg: { provider: string }; result: SecretsStatus };

  'settings.get': { arg: undefined; result: AppSettings };
  'settings.set': { arg: SettingsPatch; result: AppSettings };
  'agentSettings.get': { arg: undefined; result: { values: AgentSettings; defaults: AgentSettings } };
  'agentSettings.set': { arg: Partial<AgentSettings>; result: { values: AgentSettings; defaults: AgentSettings } };
  'agentSettings.reset': { arg: undefined; result: { values: AgentSettings; defaults: AgentSettings } };

  /** System folder picker; null when cancelled. */
  'projects.pick': { arg: undefined; result: ProjectInfo | null };
  'projects.setTrust': { arg: { path: string; trusted: boolean }; result: ProjectInfo };
  /** The project's git repository (the composer's Worktree checkbox). */
  'projects.git': { arg: { path: string }; result: GitInfo };

  /** "@" list: files and folders of a project (or of a worktree session's folder), honoring .gitignore. */
  'files.list': { arg: { projectPath: string; query?: string; limit?: number }; result: { entries: FileEntry[]; truncated: boolean } };
  /** "+" system file dialog; [] when cancelled. */
  'files.pickAttachments': { arg: undefined; result: AttachmentInfo[] };
  'files.discardAttachment': { arg: { token: string }; result: null };

  'checkpoints.list': { arg: { sessionId: string }; result: CheckpointInfo[] };
  /** Reverts the last change of a file. `conflict` when it changed since; retry with `force`. */
  'checkpoints.revert': { arg: { sessionId: string; path: string; force?: boolean }; result: RevertResult };
  'checkpoints.content': { arg: { sessionId: string; checkpointId: string }; result: CheckpointContent };

  /** Subagents of the session's running process (src/shared/subagents.ts); [] when it is not running. */
  'subagents.list': { arg: { sessionId: string }; result: SubagentSnapshot[] };
  /** Stops a subagent's current run. */
  'subagents.stop': { arg: { sessionId: string; id: string }; result: SubagentSnapshot };
  /** Writes to a subagent from its card: into its running turn, or continues it from its file (starting the session's pi if needed). */
  'subagents.send': { arg: { sessionId: string; id: string; message: string }; result: SubagentSnapshot };
  /** Entries of a subagent's session file (`subagentsDir`, src/main/session-paths.ts) from byte `from`, and the offset to continue from. */
  'subagents.entries': { arg: { file: string; from?: number }; result: { entries: SessionEntry[]; next: number } };

  /** The session's task list (src/shared/tasks.ts); [] when it has none. */
  'tasks.list': { arg: { sessionId: string }; result: Task[] };

  /** The session's built-in browser (src/shared/browser.ts). */
  'browser.state': { arg: { sessionId: string }; result: BrowserState };
  /** Opens a tab the user sees (not the agent's), with an address typed in the panel. */
  'browser.openTab': { arg: { sessionId: string; url?: string }; result: BrowserState };
  'browser.closeTab': { arg: { sessionId: string; tabId: string }; result: BrowserState };
  'browser.selectTab': { arg: { sessionId: string; tabId: string }; result: BrowserState };
  /** An address typed in the panel, or `back`, `forward`, `reload`, `stop`. */
  'browser.navigate': { arg: { sessionId: string; tabId: string; target: string }; result: BrowserState };
  /** Where the panel shows the session's active tab (window coordinates); nulls hide it (a menu or dialog covers the panel, another panel or session is shown). */
  'browser.setView': { arg: { sessionId: string | null; area: Rect | null }; result: null };
  'browser.emulate': { arg: { sessionId: string; tabId: string; emulation: Emulation }; result: BrowserState };
  /** Element picking on the active tab: picked elements arrive as `browser.picked`. */
  'browser.pick': { arg: { sessionId: string; on: boolean }; result: BrowserState };
  /** Answers the page's alert, confirm or prompt. */
  'browser.dialog': { arg: { sessionId: string; tabId: string; accept: boolean; text?: string }; result: BrowserState };
  /** Removes the agent's mocks of a tab: one pattern or all. */
  'browser.removeMocks': { arg: { sessionId: string; tabId: string; pattern?: string }; result: BrowserState };
  /** Opens the tab's page in the system browser. */
  'browser.openExternal': { arg: { sessionId: string; tabId: string }; result: null };
  /** Chromium's developer tools for the tab. */
  'browser.devtools': { arg: { sessionId: string; tabId: string }; result: null };
  /** Deletes cookies, cache and storage of the built-in browser (every session's tabs). */
  'browser.clearData': { arg: undefined; result: null };
  /** Forgets a picked element that will not be sent. */
  'browser.discardElement': { arg: { token: string }; result: null };
}

/** A call name. */
export type CallName = keyof CallMap;
/** Argument type of a call. */
export type CallArg<K extends CallName> = CallMap[K]['arg'];
/** Result type of a call. */
export type CallResult<K extends CallName> = CallMap[K]['result'];

/** Every event the main process pushes. */
export interface EventMap {
  /** A pi record of a running session (streaming deltas, tool calls, compaction, extension dialogs). */
  'pi.event': { sessionId: string; event: PiEvent };
  'session.status': { sessionId: string; status: SessionRunStatus };
  /** pi's state of a running session changed (start, settle, model, effort, name, fork). */
  'session.state': { sessionId: string; state: PiState };
  /** Fresh session stats (context meter) after a turn settled or compaction ended. */
  'session.stats': { sessionId: string; stats: PiSessionStats };
  /** The process now runs another session (after fork or clone, or when a restart re-created an unsaved session). */
  'session.replaced': { previousId: string; sessionId: string; reason: 'fork' | 'clone' | 'restart' };
  /** pi exited unexpectedly; the next call on the session starts it again. */
  'pi.crashed': { sessionId: string; code: number | null; signal: string | null; stderr: string };
  /** Session files changed on disk (new session, turn ended, rename, fork): reload `sessions.list`. */
  'sessions.changed': Record<string, never>;
  'catalog.updated': CatalogState;
  /** A session's browser changed; `agentOpened`: the agent opened a tab (the panel may open itself). */
  'browser.state': { sessionId: string; state: BrowserState; agentOpened: boolean };
  /** The user picked an element in the browser panel. */
  'browser.picked': { sessionId: string; element: PickedElement };
}

/** An event name. */
export type EventName = keyof EventMap;

/** Calls and events of `window.nullcode` (`ready` is declared in src/shared/ipc.ts). */
export interface BridgeCalls {
  /**
   * Calls the main process.
   * @param name Call name.
   * @param arg Its argument (`undefined` for calls without one).
   * @returns The typed result; never rejects for expected failures.
   */
  call<K extends CallName>(name: K, ...arg: CallArg<K> extends undefined ? [] | [undefined] : [CallArg<K>]): Promise<Result<CallResult<K>>>;
  /**
   * Subscribes to a main-process event.
   * @param name Event name.
   * @param listener Receives the payload.
   * @returns Unsubscribe function.
   */
  on<K extends EventName>(name: K, listener: (payload: EventMap[K]) => void): () => void;
}
