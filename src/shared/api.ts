import type { McpImportResult, McpServerInfo, McpStatus } from './mcp.ts';
import type { BrowserState, Emulation, PickedElement, Rect } from './browser.ts';
import type { ChangeRefs, ChangeScope, ChangeSet } from './changes.ts';
import type { AppError, Result } from './errors.ts';
import type { PiEvent, PiQueue, PiSessionStats, PiSlashCommand, PiState, QueueMode, SessionEntry, ThinkingLevel } from './pi-types.ts';
import { REPO_URL } from './release.ts';
import type { DetectedLanguage, MicrophoneChoice, SpeechLanguageChoice, SpeechText } from './speech.ts';
import { DEFAULT_SUBAGENT_DEPTH, type SubagentSnapshot } from './subagents.ts';
import type { Task } from './tasks.ts';
import type { ProcessOutput, ProcessSnapshot } from './processes.ts';
import type { SandboxStatus } from './sandbox.ts';
import type { GitInfo, SessionWorktree } from './worktrees.ts';

/** Where Git for Windows is downloaded (the Windows agent's bash is Git Bash). */
export const GIT_FOR_WINDOWS_URL = 'https://git-scm.com/download/win';
export const LATEST_RELEASE_PAGE = `${REPO_URL}/releases/latest`;

/** OpenCode Go (a subscription): its model list is fetched from OpenCode (src/main/catalog/). */
export const OPENCODE_GO = 'opencode-go';

export interface ProviderDef {
  id: string;
  name: string;
  /** Variable pi itself reads the key from (pi-ai `env-api-keys.js`); the app never sets it, e2e runs read their key from it. */
  env: string;
  /** pi's default model of the provider (`defaultModelPerProvider`, core/model-resolver.js). */
  defaultModel: string;
}

/**
 * Every pi provider that works with an API key alone, in picker order: OpenCode Go first (the
 * default), then the rest. test/catalog.test.ts checks this list and `UNSUPPORTED_PROVIDERS`
 * against pi's registry, so a provider a pi update adds fails it until it is placed in one.
 */
export const PROVIDERS: ReadonlyArray<ProviderDef> = [
  { id: OPENCODE_GO, name: 'OpenCode Go', env: 'OPENCODE_API_KEY', defaultModel: 'kimi-k3.1-pro' },
  { id: 'opencode', name: 'OpenCode Zen', env: 'OPENCODE_API_KEY', defaultModel: 'kimi-k3.1-pro' },
  { id: 'kimi-coding', name: 'Kimi Code', env: 'KIMI_API_KEY', defaultModel: 'kimi-for-coding' },
  { id: 'zai', name: 'Z.ai Coding Plan', env: 'ZAI_API_KEY', defaultModel: 'glm-5.3' },
  { id: 'anthropic', name: 'Anthropic', env: 'ANTHROPIC_API_KEY', defaultModel: 'claude-opus-5-5' },
  { id: 'openrouter', name: 'OpenRouter', env: 'OPENROUTER_API_KEY', defaultModel: 'moonshotai/kimi-k2.7-code' },
  { id: 'huggingface', name: 'Hugging Face', env: 'HF_TOKEN', defaultModel: 'moonshotai/Kimi-K2.7-Code' },
  { id: 'openai', name: 'OpenAI', env: 'OPENAI_API_KEY', defaultModel: 'gpt-6.2-sol' },
  { id: 'google', name: 'Google Gemini', env: 'GEMINI_API_KEY', defaultModel: 'gemini-4-argon' },
  { id: 'google-vertex', name: 'Google Vertex AI', env: 'GOOGLE_CLOUD_API_KEY', defaultModel: 'gemini-4-argon' },
  { id: 'xai', name: 'xAI', env: 'XAI_API_KEY', defaultModel: 'grok-4.7' },
  { id: 'deepseek', name: 'DeepSeek', env: 'DEEPSEEK_API_KEY', defaultModel: 'deepseek-v4-pro' },
  { id: 'mistral', name: 'Mistral', env: 'MISTRAL_API_KEY', defaultModel: 'mistral-medium-latest' },
  { id: 'meta', name: 'Meta', env: 'META_API_KEY', defaultModel: 'muse-spark-1.3' },
  { id: 'groq', name: 'Groq', env: 'GROQ_API_KEY', defaultModel: 'openai/gpt-oss-120b' },
  { id: 'cerebras', name: 'Cerebras', env: 'CEREBRAS_API_KEY', defaultModel: 'gpt-oss-120b' },
  { id: 'fireworks', name: 'Fireworks', env: 'FIREWORKS_API_KEY', defaultModel: 'accounts/fireworks/models/kimi-k3' },
  { id: 'together', name: 'Together', env: 'TOGETHER_API_KEY', defaultModel: 'moonshotai/Kimi-K3' },
  { id: 'baseten', name: 'Baseten', env: 'BASETEN_API_KEY', defaultModel: 'zai-org/GLM-5.3' },
  { id: 'nvidia', name: 'NVIDIA', env: 'NVIDIA_API_KEY', defaultModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
  { id: 'vercel-ai-gateway', name: 'Vercel AI Gateway', env: 'AI_GATEWAY_API_KEY', defaultModel: 'zai/glm-5.3' },
  { id: 'moonshotai', name: 'Moonshot AI', env: 'MOONSHOT_API_KEY', defaultModel: 'kimi-k2.7-code' },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN', env: 'MOONSHOT_API_KEY', defaultModel: 'kimi-k2.7-code' },
  { id: 'zai-coding-cn', name: 'Z.ai Coding CN', env: 'ZAI_CODING_CN_API_KEY', defaultModel: 'glm-5.3' },
  { id: 'minimax', name: 'MiniMax', env: 'MINIMAX_API_KEY', defaultModel: 'MiniMax-M3' },
  { id: 'minimax-cn', name: 'MiniMax CN', env: 'MINIMAX_CN_API_KEY', defaultModel: 'MiniMax-M3' },
  { id: 'ant-ling', name: 'Ant Ling', env: 'ANT_LING_API_KEY', defaultModel: 'Ling-3.1-flash' },
  { id: 'qwen-token-plan', name: 'Qwen Token Plan Team', env: 'QWEN_TOKEN_PLAN_TEAM_API_KEY', defaultModel: 'qwen3.8-max' },
  { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan Team CN', env: 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', defaultModel: 'qwen3.8-max' },
  { id: 'qwen-token-plan-individual', name: 'Qwen Token Plan Individual', env: 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', defaultModel: 'qwen3.8-max' },
  { id: 'qwen-token-plan-individual-cn', name: 'Qwen Token Plan Individual CN', env: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', defaultModel: 'qwen3.8-max' },
  { id: 'xiaomi', name: 'Xiaomi MiMo', env: 'XIAOMI_API_KEY', defaultModel: 'mimo-v2.6-pro' },
  { id: 'xiaomi-token-plan-ams', name: 'Xiaomi Token Plan AMS', env: 'XIAOMI_TOKEN_PLAN_AMS_API_KEY', defaultModel: 'mimo-v2.6-pro' },
  { id: 'xiaomi-token-plan-cn', name: 'Xiaomi Token Plan CN', env: 'XIAOMI_TOKEN_PLAN_CN_API_KEY', defaultModel: 'mimo-v2.6-pro' },
  { id: 'xiaomi-token-plan-sgp', name: 'Xiaomi Token Plan SGP', env: 'XIAOMI_TOKEN_PLAN_SGP_API_KEY', defaultModel: 'mimo-v2.6-pro' },
];

/**
 * Why a pi provider is not in `PROVIDERS` (todo.md): `login`, a subscription sign-in (or Radius,
 * which fetches its catalog itself); `fields`, settings beside the key (Azure's endpoint,
 * Cloudflare's account); `cloud`, a cloud account's credentials; `no-chat`, no chat models.
 */
export type UnsupportedReason = 'login' | 'fields' | 'cloud' | 'no-chat';

/** pi's providers nullcode does not offer yet; Settings → Providers search names them. */
export const UNSUPPORTED_PROVIDERS: ReadonlyArray<{ id: string; name: string; reason: UnsupportedReason }> = [
  { id: 'github-copilot', name: 'GitHub Copilot', reason: 'login' },
  { id: 'openai-codex', name: 'OpenAI Codex (ChatGPT Plus/Pro)', reason: 'login' },
  { id: 'google-ai-ultra', name: 'Google AI Ultra', reason: 'login' },
  { id: 'radius', name: 'Radius', reason: 'login' },
  { id: 'azure', name: 'Azure OpenAI', reason: 'fields' },
  { id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', reason: 'fields' },
  { id: 'cloudflare-ai-gateway', name: 'Cloudflare AI Gateway', reason: 'fields' },
  { id: 'amazon-bedrock', name: 'Amazon Bedrock', reason: 'cloud' },
  { id: 'typesafe', name: 'TypeSafe', reason: 'no-chat' },
];

/**
 * Every variable pi reads a provider's key from, for all of pi's providers (a test compares it with
 * pi): never inherited, so pi's keys come only from the secret store. Cloud credentials (AWS,
 * Google ADC) are not keys and pass through.
 */
export const PI_KEY_VARIABLES: ReadonlySet<string> = new Set([
  'AI_GATEWAY_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANT_LING_API_KEY', 'AZURE_OPENAI_API_KEY',
  'BASETEN_API_KEY', 'CEREBRAS_API_KEY', 'CLOUDFLARE_API_KEY', 'COPILOT_GITHUB_TOKEN', 'DEEPSEEK_API_KEY', 'FIREWORKS_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_CLOUD_API_KEY', 'GROQ_API_KEY', 'HF_TOKEN', 'KIMI_API_KEY', 'META_API_KEY', 'MINIMAX_API_KEY',
  'MINIMAX_CN_API_KEY', 'MISTRAL_API_KEY', 'MOONSHOT_API_KEY', 'NVIDIA_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY', 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', 'QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', 'RADIUS_API_KEY',
  'TOGETHER_API_KEY', 'TYPESAFE_API_KEY', 'XAI_API_KEY', 'XIAOMI_API_KEY', 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_CN_API_KEY', 'XIAOMI_TOKEN_PLAN_SGP_API_KEY', 'ZAI_API_KEY', 'ZAI_CODING_CN_API_KEY',
]);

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

export function ownsKey(id: string): boolean {
  return KEY_OWNERS.some((p) => p.id === id);
}

export function keyName(ownerId: string): string {
  return PROVIDERS.filter((p) => keyOwner(p.id) === ownerId).map((p) => p.name).join(' · ');
}

/**
 * Providers the user adds in Settings → Providers. pi-package/extensions/runtime-env.ts registers
 * them with pi from `ADDED_PROVIDERS_FILE`, which the catalog writes (src/main/catalog/added.ts).
 * A key is optional for both kinds.
 * - llama.cpp: one router, through pi's built-in provider (pi-package/extensions/llama.ts).
 *   The file holds only its address.
 * - OpenAI-compatible: as many as the user likes (local servers, niche providers). Its model list
 *   often names only ids, so pi's model fields can be set by hand (`CompatibleSettings`).
 */
/** pi's own id of its llama.cpp provider. */
export const LLAMA_CPP = 'llama.cpp';
export const LLAMA_CPP_NAME = 'llama.cpp';
/** pi's default llama.cpp router address (`DEFAULT_LLAMA_SERVER_URL`, extensions/llama/provider.js). */
export const LLAMA_CPP_DEFAULT_URL = 'http://127.0.0.1:9931';
/** Ids of OpenAI-compatible providers: never one of pi's or `PROVIDERS`, and they fit `MODEL_REF`. */
export const COMPATIBLE_ID = /^custom-[0-9a-f]{8}$/;
export const MAX_COMPATIBLE_PROVIDERS = 64;
/** Largest `CompatibleSettings`, as JSON. */
export const MAX_SETTINGS_BYTES = 256 * 1024;
/** In pi's agent dir. */
export const ADDED_PROVIDERS_FILE = 'nullcode-providers.json';

export function isAddedProvider(id: string): boolean {
  return id === LLAMA_CPP || COMPATIBLE_ID.test(id);
}

/** Prefix of the variables that carry saved keys to pi: runtime-env deletes every variable with it. */
export const KEY_ENV_PREFIX = 'NULLCODE_KEY_';

export function storedKeyEnv(id: string): string {
  return `${KEY_ENV_PREFIX}${id.replace(/^custom-/, '').replace(/[-.]/g, '_').toUpperCase()}`;
}

/** The provider whose key form serves a provider (OpenCode Zen: OpenCode Go's), or null when nullcode stores no key for it. */
export function keyHolder(id: string): string | null {
  if (isAddedProvider(id)) return id;
  const owner = keyOwner(id);
  return ownsKey(owner) ? owner : null;
}

/** The variable a provider's saved key reaches pi in, or null when nullcode stores none under this id. */
export function keyEnv(id: string): string | null {
  return keyHolder(id) === id ? storedKeyEnv(id) : null;
}

/**
 * Fields of pi's model config (`ProviderChatModelConfig`, models.json docs) a user may set for a
 * model of an OpenAI-compatible provider; the rest (id, api, address, headers) is nullcode's.
 */
export const MODEL_FIELDS = ['name', 'contextWindow', 'maxTokens', 'reasoning', 'thinkingLevelMap', 'input', 'compat', 'samplingParams', 'inputLimits', 'promptCache', 'cost'] as const;

/**
 * What the user writes for an OpenAI-compatible provider, in pi's terms. A field set here wins over
 * what the server lists; a model the server does not list is added.
 */
export interface CompatibleSettings {
  /** pi's `compat` for every model; a model's own `compat` wins per field. */
  compat?: Record<string, unknown>;
  /** By model id: `MODEL_FIELDS` values. */
  models?: Record<string, Record<string, unknown>>;
}

export interface LlamaInput {
  baseUrl: string;
}

export interface CompatibleInput {
  name: string;
  /** The API root, usually ending in `/v1`. */
  baseUrl: string;
}

/** Result of the last model list fetch. */
export interface FetchStatus {
  fetchedAt: string | null;
  error: AppError | null;
}

export type LlamaProvider = LlamaInput & FetchStatus;
export type CompatibleProvider = CompatibleInput & FetchStatus & {
  id: string;
  settings: CompatibleSettings;
  /** Models of the last fetched list left out because their ids do not fit `MODEL_REF`. */
  skipped?: number;
};

/**
 * A model reference `<provider>/<model id>`, the form of `--model` without the effort suffix. Ids
 * are what a server calls its models (`...:free`, `~openai/gpt-latest`, `/models/My Model.gguf`,
 * `C:\m\q.gguf`): pi takes any text but trims the reference (core/model-resolver.js, pi 1.11.0), so
 * only control characters and spaces at the ends are refused. Provider ids never contain `/`.
 */
export const MODEL_REF = /^[a-z0-9][a-z0-9.-]{0,39}\/(?!\s)[^\p{Cc}]{1,200}(?<!\s)$/u;

export function modelRef(provider: string, id: string): string {
  return `${provider}/${id}`;
}

export function parseModelRef(ref: string): { provider: string; id: string } {
  const slash = ref.indexOf('/');
  return slash < 0 ? { provider: '', id: ref } : { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}

export const DEFAULT_MODEL = modelRef(OPENCODE_GO, PROVIDERS[0]!.defaultModel);
/** Default effort of new sessions (pi clamps it to the model's levels). */
export const DEFAULT_EFFORT: ThinkingLevel = 'high';

/** Model (`modelRef`) and effort of a new session; unset fields come from the settings. */
export interface ModelChoice { model?: string; effort?: ThinkingLevel }

export const LANGUAGES = ['ru', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];
/** `--bg` of each theme (styles.css): the window's color before the page paints, and what e2e expects. */
export const PAGE_BG = { light: '#faf6f2', dark: '#1b1917' } as const;
/** `--fg` of each theme: the window buttons over the page, where Electron draws them. */
export const PAGE_FG = { light: '#201c17', dark: '#e9e7e5' } as const;

/** Idle-stop choices of Settings → General, in minutes; 0 means never (src/main/sessions/idle.ts). */
export const IDLE_STOP_CHOICES = [5, 15, 30, 60, 0] as const;
export const DEFAULT_IDLE_STOP_MINUTES = 15;

export const CLIPBOARD_MAX_CHARS = 4 * 1024 * 1024;

export type GitBashStatus =
  | { status: 'not-needed' }
  | { status: 'found'; path: string }
  | { status: 'missing'; installUrl: string; searched: string[] };

export interface SystemInfo {
  platform: string;
  arch: string;
  appVersion: string;
  piVersion: string;
  versions: { electron: string; chrome: string; node: string };
  /** userData: every file the app writes lives here. */
  dataDir: string;
  gitBash: GitBashStatus;
  tools: { fd: boolean; rg: boolean };
}

export interface UpdateCheck {
  latest: string;
  newer: boolean;
  publishedAt: string | null;
  /** This platform's files to install by hand (src/shared/release.ts), the one to suggest first; [] when it has none. */
  assets: string[];
  /** The app can install it itself; otherwise the user takes a file from the release page. */
  installable: boolean;
}

export interface UpdateState {
  /** `ready`: downloaded, but installing it failed; it can be tried again. */
  step: 'idle' | 'checking' | 'downloading' | 'ready' | 'installing';
  /** The last check's answer. */
  release: UpdateCheck | null;
  /** Bytes, while downloading. */
  received: number;
  total: number;
  failed: { during: 'check' | 'download' | 'install'; error: AppError } | null;
}

/** What deleting worktrees destroys for good. */
export interface WorktreeLoss {
  /** Uncommitted files. */
  files: boolean;
  /** Commits no other branch has. */
  commits: boolean;
  /** git could not tell. */
  unknown: boolean;
}

/** `background`: no turn runs, but a subagent works or the user's `/compact` does. */
export type SessionRunStatus = 'stopped' | 'starting' | 'idle' | 'streaming' | 'background';

export interface SessionSummary {
  id: string;
  /** Session name, else the first user message (trimmed), else "". */
  title: string;
  name: string | null;
  firstMessage: string | null;
  cwd: string;
  /** Folder the sidebar groups the session under: `cwd`, or for a worktree session the project folder it was made from. */
  project: string;
  worktree: SessionWorktree | null;
  /** pi and its tools run in the project's container (src/shared/sandbox.ts). */
  sandbox: boolean;
  /** `project`: cwd is a project folder; `nofolder`: the session's own empty folder under userData (src/main/paths.ts `isNoFolder`). */
  kind: 'project' | 'nofolder';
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

export interface ProjectInfo {
  path: string;
  name: string;
  exists: boolean;
  /** The folder has `.pi/` (project prompts, skills, extensions, settings) and needs a trust decision. */
  hasPiDir: boolean;
  /** `not-needed` without `.pi/`; `unset` means pi ignores `.pi/` until the user decides. */
  trust: 'trusted' | 'denied' | 'unset' | 'not-needed';
}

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

export interface CatalogState {
  models: ModelInfo[];
  /** `live`: fetched now; `cache`: last successful fetch; `builtin`: pi's bundled list (never fetched). */
  source: 'live' | 'cache' | 'builtin';
  fetchedAt: string | null;
  /** Why the last fetch failed, if it did. */
  error: AppError | null;
  /** Added providers (their models are in `models`); `compatible` in the order they were added. */
  llama: LlamaProvider | null;
  compatible: CompatibleProvider[];
}

/** Key storage backend as Electron safeStorage reports it. `basic_text` (Linux without a keyring) is nearly plain text. */
export type SecretBackend = 'keychain' | 'dpapi' | 'libsecret' | 'kwallet' | 'basic_text' | 'unknown';

/** Key state of one provider; the key itself never leaves the main process. */
export interface ProviderKeyStatus {
  id: string;
  name: string;
  configured: boolean;
  /** `keyTail` of the key; null without one. */
  last4: string | null;
}

/** What the UI shows of a key: its last 4 characters, or '' for one so short that they would give it away. */
export function keyTail(key: string): string {
  return key.length >= 8 ? key.slice(-4) : '';
}

export interface SecretsStatus {
  backend: SecretBackend;
  encryptionAvailable: boolean;
  /** True for `basic_text`: warn the user. */
  weak: boolean;
  /** Whether one of `providers` has a key (saved or from the app's environment); added providers need none. */
  hasKey: boolean;
  providers: ProviderKeyStatus[];
  /** Keys of added providers, by provider id (only those that have one). */
  added: Record<string, { last4: string; savedAt: string }>;
}

/** App settings (userData/settings.json). Panel widths are renderer-local and not stored here. */
export interface AppSettings {
  language: Language;
  theme: Theme;
  /** `provider/id` (`modelRef`). */
  defaultModel: string;
  defaultEffort: ThinkingLevel;
  trust: Record<string, 'trusted' | 'denied'>;
  /** Stop a pi process after this many idle minutes (one of `IDLE_STOP_CHOICES`); 0 = never. */
  idleStopMinutes: number;
  /** Of voice input. */
  speechLanguage: SpeechLanguageChoice;
  /** null: the system's default. */
  microphone: MicrophoneChoice | null;
  dictationKey: string;
}

export type SettingsPatch = Partial<Pick<AppSettings, 'language' | 'theme' | 'defaultModel' | 'defaultEffort' | 'idleStopMinutes' | 'speechLanguage' | 'microphone' | 'dictationKey'>>;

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
  /** nullcode's own: how deep subagents may nest (`NULLCODE_SUBAGENT_DEPTH`); 0 = no subagents, 1 = subagents cannot start their own. */
  subagentDepth: number;
  /** nullcode's own: the tools `web_search` and `web_fetch` (pi-package/extensions/web.ts, `NULLCODE_WEB`). */
  webTools: boolean;
  /** nullcode's own: the `browser` tool of the built-in browser (pi-package/extensions/browser.ts, `NULLCODE_BROWSER`), not in subagents. */
  browserTools: boolean;
  /** nullcode's own: sandboxed sessions get the token of the user's `gh` login (`GH_TOKEN`). */
  sandboxGithub: boolean;
}

/** pi 1.11.0 defaults of the Agent keys, and nullcode's defaults for `subagentDepth`, `webTools`, `browserTools` and `sandboxGithub` (core/settings-defaults.js; test/stores.test.ts compares them). */
export const AGENT_DEFAULTS: Readonly<AgentSettings> = Object.freeze({
  compactionEnabled: true,
  keepRecentTokens: 20000,
  reserveTokens: 16384,
  retryEnabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
  shellPath: '',
  skillCommands: true,
  subagentDepth: DEFAULT_SUBAGENT_DEPTH,
  webTools: true,
  browserTools: true,
  sandboxGithub: false,
});

/** A picked file that cannot be attached. */
export interface RejectedFile {
  name: string;
  reason: 'too-large' | 'unsupported-file' | 'unreadable';
}

/** Largest picture taken as an attachment; larger files are refused before they are read. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Files taken in one paste or drop. */
export const MAX_ATTACHMENTS = 50;

/** A file picked with the "+" dialog, pasted or dropped; content stays in the main process until the prompt. */
export interface AttachmentInfo {
  /** Opaque handle for `turn.prompt`. */
  token: string;
  name: string;
  size: number;
  kind: 'image' | 'text';
  mimeType: string;
}

export type PromptAttachment =
  | { kind: 'upload'; token: string }
  /** A project file or folder from "@" (path relative to the session cwd, `/` separators). */
  | { kind: 'file'; path: string }
  | { kind: 'chat'; sessionId: string }
  | { kind: 'element'; token: string };

export interface FileEntry {
  /** Relative to the project folder, `/` separators; directories end with `/`. */
  path: string;
  dir: boolean;
}

export interface SearchHit {
  sessionId: string;
  title: string;
  /** Text around the first match (or the title). */
  snippet: string;
  field: 'title' | 'text';
}

export interface OpenedSession {
  sessionId: string;
  state: PiState;
  /** All entries (all branches, append order); `leafId` ends the active branch. */
  entries: SessionEntry[];
  leafId: string | null;
  /** Messages the model has not got yet, as `queue_update` gives them. */
  queued: PiQueue;
}

export interface CallMap {
  'system.info': { arg: undefined; result: SystemInfo };
  'system.revealDataFolder': { arg: undefined; result: null };
  /** Opens an http(s) URL with a host and no credentials in the default browser; any other URL is rejected. */
  'system.openExternal': { arg: { url: string }; result: null };
  /** Asks GitHub for the latest release (the app's only update request; never automatic). */
  'updates.state': { arg: undefined; result: UpdateState };
  /** These answer once done; how it went is in the state (event `updates.state`). */
  'updates.check': { arg: undefined; result: null };
  'updates.cancel': { arg: undefined; result: null };
  /** Downloads the update and installs it; the app quits and starts again. */
  'updates.install': { arg: undefined; result: null };
  /** Writes text to the system clipboard (the renderer has no clipboard permission). */
  'clipboard.writeText': { arg: { text: string }; result: null };

  'sessions.list': { arg: undefined; result: { sessions: SessionSummary[]; projects: ProjectInfo[] } };
  'sessions.search': { arg: { query: string; limit?: number }; result: SearchHit[] };
  'sessions.open': { arg: { sessionId: string }; result: OpenedSession };
  'sessions.create': { arg: { projectPath: string } & ModelChoice; result: OpenedSession };
  'sessions.createNoFolder': { arg: ModelChoice; result: OpenedSession };
  'sessions.close': { arg: { sessionId: string }; result: null };
  'sessions.rename': { arg: { sessionId: string; name: string }; result: null };
  /** Stops the sessions and deletes their files (and the own folder of a session without a project folder) for good. */
  'sessions.delete': { arg: { sessionIds: string[] }; result: null };
  /** What deleting the sessions would destroy in the worktrees that go with them. */
  'sessions.worktreeLoss': { arg: { sessionIds: string[] }; result: WorktreeLoss };
  /** Branch from a message: fork at a user message; under an assistant reply fork at the next user message, or clone when it is the last. */
  'sessions.fork': { arg: { sessionId: string; entryId: string }; result: OpenedSession & { mode: 'fork' | 'clone'; prefill: string | null; parentId: string } };
  /** Entries in append order; with `since`, only those appended after that entry (`not-found` when pi does not know it). */
  'sessions.entries': { arg: { sessionId: string; since?: string }; result: { entries: SessionEntry[]; leafId: string | null } };
  /** The saved entries of a session that cannot start, read from its file. */
  'sessions.saved': { arg: { sessionId: string }; result: { entries: SessionEntry[]; leafId: string | null } };

  /**
   * Sends a prompt; while pi streams it is queued as a steer. `worktree` is the
   * composer's toggle: the first prompt of a project session moves it into its own worktree
   * where `canWorktree` (src/shared/worktrees.ts) allows one. `sandbox` is the other toggle: the
   * first prompt moves the session into its project's container.
   */
  'turn.prompt': { arg: { sessionId: string; text: string; attachments?: PromptAttachment[]; worktree?: boolean; sandbox?: boolean }; result: { disposition: 'started' | 'queued' | 'handled' } };
  /** Moves a queued message (its text as pi holds it) to the other mode; nothing happens when the model already got it. */
  'turn.setQueueMode': { arg: { sessionId: string; text: string; mode: QueueMode }; result: null };
  /** Takes a queued message (its text as pi holds it) out of `mode`'s list; `removed` is false when the model already got it, `error` names a failure to queue the others again. */
  'turn.dequeue': { arg: { sessionId: string; text: string; mode: QueueMode }; result: { removed: boolean; error: AppError | null } };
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
  /** Connects llama.cpp or changes its address (and `key`, when given), then fetches its model list. */
  'llama.save': { arg: LlamaInput & { key?: string }; result: { catalog: CatalogState; secrets: SecretsStatus; settings: AppSettings } };
  /** Fetches llama.cpp's list alone, as pi's `/model` does each time it opens. */
  'llama.refresh': { arg: undefined; result: CatalogState };
  /** Loads a llama.cpp model whose thinking levels are unknown, then fetches the list. */
  'llama.load': { arg: { id: string }; result: CatalogState };
  /** Disconnects llama.cpp and drops its key; the default model changes when it was one of its models. */
  'llama.remove': { arg: undefined; result: { catalog: CatalogState; secrets: SecretsStatus; settings: AppSettings } };
  /** Adds an OpenAI-compatible provider (no `id`) or changes its name, address or key, then fetches its model list. */
  'compatible.save': { arg: CompatibleInput & { id?: string; key?: string }; result: { id: string; catalog: CatalogState; secrets: SecretsStatus; settings: AppSettings } };
  /** Replaces a provider's hand-set model settings (checked like pi's model config). */
  'compatible.settings': { arg: { id: string; settings: CompatibleSettings }; result: CatalogState };
  /** As `llama.remove`. */
  'compatible.remove': { arg: { id: string }; result: { catalog: CatalogState; secrets: SecretsStatus; settings: AppSettings } };

  'secrets.status': { arg: undefined; result: SecretsStatus };
  /** Connecting a provider, here and by `llama.save` and `compatible.save`, changes the default model when that one's provider is not connected. */
  'secrets.set': { arg: { provider: string; key: string }; result: { secrets: SecretsStatus; settings: AppSettings } };
  'secrets.remove': { arg: { provider: string }; result: SecretsStatus };

  'mcp.list': { arg: undefined; result: McpServerInfo[] };
  /** Adds the servers of a pasted `mcpServers` configuration (src/main/mcp.ts). */
  'mcp.import': { arg: { json: string }; result: McpImportResult };
  'mcp.setEnabled': { arg: { name: string; enabled: boolean }; result: McpServerInfo[] };
  /** Connects an enabled server once, as a session would, and tells how it went. */
  'mcp.check': { arg: { name: string }; result: McpStatus };
  'mcp.remove': { arg: { name: string }; result: McpServerInfo[] };

  'settings.get': { arg: undefined; result: AppSettings };
  'settings.set': { arg: SettingsPatch; result: AppSettings };
  'agentSettings.get': { arg: undefined; result: { values: AgentSettings; defaults: AgentSettings } };
  'agentSettings.set': { arg: Partial<AgentSettings>; result: { values: AgentSettings; defaults: AgentSettings } };
  'agentSettings.reset': { arg: undefined; result: { values: AgentSettings; defaults: AgentSettings } };

  /** System folder picker; null when cancelled. */
  'projects.pick': { arg: undefined; result: ProjectInfo | null };
  /** The slash commands a new session in the folder will have (null: one without a folder), as `turn.commands` but without extension commands. */
  'projects.commands': { arg: { path: string | null }; result: PiSlashCommand[] };
  'projects.setTrust': { arg: { path: string; trusted: boolean }; result: ProjectInfo };
  /** A project folder or a worktree session's folder, as `projects.openTerminal`. */
  'projects.git': { arg: { path: string }; result: GitInfo };
  /** The system terminal in a project folder or a worktree session's folder. */
  'projects.openTerminal': { arg: { path: string }; result: null };

  /** Whether sandboxed sessions can run now (asks the docker command). */
  'sandbox.status': { arg: undefined; result: SandboxStatus };
  /** Removes the container of a sandboxed session's project with what is installed in it; chats and files stay. `busy` while an agent works there. */
  'sandbox.reset': { arg: { sessionId: string }; result: null };

  /** "@" list: files and folders of a project (or of a worktree session's folder), honoring .gitignore. */
  'files.list': { arg: { projectPath: string; query?: string; limit?: number }; result: { entries: FileEntry[]; truncated: boolean } };
  /** "+" system file dialog; [] when cancelled. */
  'files.pickAttachments': { arg: undefined; result: { attachments: AttachmentInfo[]; rejected: RejectedFile[] } };
  /** Files pasted or dropped into the composer: their content, never a path. */
  'files.addAttachments': { arg: { files: Array<{ name: string; data: Uint8Array }> }; result: { attachments: AttachmentInfo[]; rejected: RejectedFile[] } };
  'files.discardAttachment': { arg: { token: string }; result: null };

  /** Starts a voice recording; a running one is dropped. `guess`: the language a sentence is heard in until its own is found. */
  'speech.start': { arg: { guess: DetectedLanguage }; result: null };
  /** Its next audio (`SAMPLE_RATE`, src/shared/speech.ts), after the previous push has answered. */
  'speech.push': { arg: { audio: Uint8Array }; result: SpeechText };
  'speech.finish': { arg: undefined; result: SpeechText };
  'speech.cancel': { arg: undefined; result: null };

  /**
   * Puts files back to what they were before a checkpoint of each. `conflicts`: those left alone, because
   * others changed them since the agent's first change; `force` reverts them too.
   */
  'checkpoints.revert': { arg: { sessionId: string; checkpointIds: string[]; force?: boolean }; result: { conflicts: string[] } };

  /** @param ref For `branch` a `Branch.ref`, for `commit` a `Commit.sha`. */
  'changes.list': { arg: { sessionId: string; scope: ChangeScope; ref?: string }; result: ChangeSet };
  /** Branches and commits to choose from; null outside a repository. `base`: the branch that tells the commits of this one (`Branch.ref`). */
  'changes.refs': { arg: { sessionId: string; base?: string }; result: ChangeRefs | null };
  /** The whole new text of a listed file (`FileChange.id`), to show more lines around its changes; null when it has none to show. */
  'changes.text': { arg: { sessionId: string; scope: ChangeScope; id: string; ref?: string }; result: string | null };
  /** Shows a file of the session's folder or repository in the system's file manager. */
  'changes.reveal': { arg: { sessionId: string; file: string }; result: null };
  /** Opens such a file in the system's text editor. */
  'changes.open': { arg: { sessionId: string; file: string }; result: null };

  /** Subagents of the session's running process (src/shared/subagents.ts); [] when it is not running. */
  'subagents.list': { arg: { sessionId: string }; result: SubagentSnapshot[] };
  'subagents.stop': { arg: { sessionId: string; id: string }; result: SubagentSnapshot };
  /** Writes to a subagent from its card: into its running turn, or continues it from its file (starting the session's pi if needed). */
  'subagents.send': { arg: { sessionId: string; id: string; message: string }; result: SubagentSnapshot };
  /** Entries of a subagent's session file (`subagentsDir`, src/main/session-paths.ts) from byte `from`, and the offset to continue from. */
  'subagents.entries': { arg: { file: string; from?: number }; result: { entries: SessionEntry[]; next: number } };

  /** Background processes of the session's running pi (src/shared/processes.ts); [] when it is not running. */
  'processes.list': { arg: { sessionId: string }; result: ProcessSnapshot[] };
  'processes.stop': { arg: { sessionId: string; id: string }; result: ProcessSnapshot };
  /** A process's log (`ProcessSnapshot.log`) from byte `from`. */
  'processes.output': { arg: { file: string; from?: number }; result: ProcessOutput };

  /** The session's task list (src/shared/tasks.ts); [] when it has none. */
  'tasks.list': { arg: { sessionId: string }; result: Task[] };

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
  'browser.dialog': { arg: { sessionId: string; tabId: string; accept: boolean; text?: string }; result: BrowserState };
  /** Removes the agent's mocks of a tab: one pattern or all. */
  'browser.removeMocks': { arg: { sessionId: string; tabId: string; pattern?: string }; result: BrowserState };
  'browser.openExternal': { arg: { sessionId: string; tabId: string }; result: null };
  'browser.devtools': { arg: { sessionId: string; tabId: string }; result: null };
  /** Deletes cookies, cache and storage of the built-in browser (every session's tabs). */
  'browser.clearData': { arg: undefined; result: null };
  'browser.discardElement': { arg: { token: string }; result: null };
}

export type CallName = keyof CallMap;
export type CallArg<K extends CallName> = CallMap[K]['arg'];
export type CallResult<K extends CallName> = CallMap[K]['result'];

export interface EventMap {
  'pi.event': { sessionId: string; event: PiEvent };
  'session.status': { sessionId: string; status: SessionRunStatus };
  /** pi's state of a running session changed (start, settle, model, effort, name, fork). */
  'session.state': { sessionId: string; state: PiState };
  /** Fresh session stats (context meter) after a turn settled or compaction ended. */
  'session.stats': { sessionId: string; stats: PiSessionStats };
  /** The process now runs another session (after fork or clone, or when a restart re-created an unsaved session). */
  'session.replaced': { previousId: string; sessionId: string; reason: 'fork' | 'clone' | 'restart' };
  /** pi exited unexpectedly; the next call on the session starts it again. */
  /** `working`: a turn, a compaction, subagents or background commands ended with it. */
  'pi.crashed': { sessionId: string; code: number | null; signal: string | null; stderr: string; working: boolean };
  /** Session files changed on disk (new session, turn ended, rename, fork): reload `sessions.list`. */
  'sessions.changed': Record<string, never>;
  'catalog.updated': CatalogState;
  'updates.state': UpdateState;
  /** A session's browser changed; `agentOpened`: the agent opened a tab (the panel may open itself). */
  'browser.state': { sessionId: string; state: BrowserState; agentOpened: boolean };
  'browser.picked': { sessionId: string; element: PickedElement };
  /** A page's download, which the browser refused. */
  'browser.download': { sessionId: string; tabId: string; file: string };
}

export type EventName = keyof EventMap;

export interface BridgeCalls {
  call<K extends CallName>(name: K, ...arg: CallArg<K> extends undefined ? [] | [undefined] : [CallArg<K>]): Promise<Result<CallResult<K>>>;
  on<K extends EventName>(name: K, listener: (payload: EventMap[K]) => void): () => void;
}
