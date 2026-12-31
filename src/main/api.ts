/**
 * `dispatch` always validates the untrusted argument before a handler runs. Handlers only validate
 * and call the services: what a settings, key or trust change needs (pi restarts, settings sync)
 * follows from the stores' change events in `SessionService`. Electron-only actions (dialogs,
 * revealing a folder) are injected, so this module has no `electron` import.
 */
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, AGENT_DEFAULTS, CLIPBOARD_MAX_CHARS, DEFAULT_MODEL, isAddedProvider, LLAMA_CPP, MAX_SETTINGS_BYTES, parseModelRef, type CallName, type CallResult, type CatalogState, type SystemInfo } from '../shared/api.ts';
import { AppFailure, errorMessage, fail, ok, type Result } from '../shared/errors.ts';
import { COLOR_SCHEMES, CPU_RATES, isWebUrl, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, type BrowserState, type Emulation, type Rect } from '../shared/browser.ts';
import { CHANGE_SCOPES } from '../shared/changes.ts';
import type { ChangesService } from './changes.ts';
import type { CheckpointService } from './checkpoints.ts';
import type { SubagentService } from './subagents.ts';
import type { ProcessService } from './processes.ts';
import { PROCESS_ID } from '../shared/processes.ts';
import { SUBAGENT_ID } from '../shared/subagents.ts';
import { DETECTED_LANGUAGES, MAX_SPEECH_PUSH_BYTES } from '../shared/speech.ts';
import type { SpeechService } from './speech/service.ts';
import type { UpdateService } from './updates.ts';
import { parseTaskList } from '../shared/tasks.ts';
import { taskListFile } from './session-paths.ts';
import type { FileService } from './files.ts';
import { readJson, samePath } from './fs-util.ts';
import { ProjectRegistry } from './projects.ts';
import { gitInfo } from './worktrees.ts';
import type { Places } from './sandbox/places.ts';
import type { SandboxService } from './sandbox/service.ts';
import type { SecretStore } from './secrets.ts';
import type { McpStore } from './mcp.ts';
import type { mcpChecker } from './pi/mcp-check.ts';
import { MAX_MCP_IMPORT, MCP_SERVER_NAME } from '../shared/mcp.ts';
import type { SessionIndex } from './sessions/session-index.ts';
import type { SessionService } from './sessions/service.ts';
import type { AppSettingsStore } from './settings.ts';
import type { ModelCatalog } from './catalog/catalog.ts';
import { connectedModel } from './catalog/connected.ts';
import { absPath, AGENT_FIELDS, arrayOf, bool, bytes, entryId, int, intOf, jsonObject, modelRef, none, nullable, obj, oneOf, optional, patchOf, sessionId, SETTINGS_FIELDS, str, thinkingLevel, variant, type Check } from './validate.ts';

export interface ApiDeps {
  sessions: SessionService;
  index: SessionIndex;
  places: Pick<Places, 'projectOf'>;
  sandbox: Pick<SandboxService, 'status' | 'githubToken'>;
  settings: AppSettingsStore;
  secrets: SecretStore;
  mcp: Pick<McpStore, 'list' | 'import' | 'setEnabled' | 'remove' | 'launchServer'>;
  checkMcp: ReturnType<typeof mcpChecker>;
  catalog: Pick<ModelCatalog, 'refreshLlama' | 'refreshProvider' | 'loadLlama' | 'state' | 'refresh' | 'prepareLlama' | 'saveLlama' | 'removeLlama' | 'prepareCompatible' | 'saveCompatible' | 'setCompatibleSettings' | 'removeCompatible'>;
  files: FileService;
  checkpoints: CheckpointService;
  changes: ChangesService;
  subagents: SubagentService;
  processes: ProcessService;
  speech: Pick<SpeechService, 'start' | 'push' | 'finish' | 'cancel'>;
  systemInfo: () => SystemInfo;
  updates: Pick<UpdateService, 'state' | 'check' | 'cancel' | 'install'>;
  /** null when cancelled. */
  pickFolder: () => Promise<string | null>;
  /** [] when cancelled. */
  pickFiles: () => Promise<string[]>;
  revealDataFolder: () => Promise<void>;
  /** Called only with an http(s) URL that has a host and no credentials. */
  openExternal: (url: string) => Promise<void>;
  writeClipboard: (text: string) => Promise<void>;
  openTerminal: (dir: string) => Promise<void>;
  revealFile: (file: string) => void;
  openInEditor: (file: string) => Promise<void>;
  browser: BrowserApi;
}

export interface BrowserApi {
  state(sessionId: string): BrowserState;
  openTab(sessionId: string, url: string | null): Promise<BrowserState>;
  closeTab(sessionId: string, tabId: string): BrowserState;
  selectTab(sessionId: string, tabId: string): BrowserState;
  navigate(sessionId: string, tabId: string, target: string): BrowserState;
  setView(sessionId: string | null, area: Rect | null): void;
  emulate(sessionId: string, tabId: string, e: Emulation): Promise<BrowserState>;
  pick(sessionId: string, on: boolean): Promise<BrowserState>;
  answerDialog(sessionId: string, tabId: string, accept: boolean, text?: string): Promise<BrowserState>;
  removeMocks(sessionId: string, tabId: string, pattern?: string): Promise<BrowserState>;
  openExternal(sessionId: string, tabId: string): Promise<void>;
  devtools(sessionId: string, tabId: string): void;
  clearData(): Promise<void>;
  discardElement(token: string): void;
  /** Closes the tabs of deleted sessions. */
  closeSessions(sessionIds: readonly string[]): void;
}

export interface Handler<R> {
  check: Check<unknown>;
  run(arg: never): Promise<R>;
}

export type Handlers = { [K in CallName]: Handler<CallResult<K>> };

/** Pairs a check with its handler, typing `run`'s argument from the check. */
function on<A, R>(check: Check<A>, run: (arg: A) => Promise<R>): Handler<R> {
  return { check, run };
}

const subagentId = str({ min: 4, max: 40, pattern: SUBAGENT_ID });
/** A branch's full name or a commit's id: never an option or an expression of git's. */
const gitRef = str({ max: 1024, pattern: /^(?:refs\/(?:heads|remotes)\/[^\s~^:?*[\\]+|[0-9a-f]{40}|[0-9a-f]{64})$/ });
const processId = str({ min: 4, max: 20, pattern: PROCESS_ID });

const token = str({ max: 64, pattern: /^[0-9a-f-]{36}$/ });
const attachment = variant('kind', {
  upload: obj({ kind: oneOf(['upload'] as const), token }),
  file: obj({ kind: oneOf(['file'] as const), path: str({ min: 1, max: 4096 }) }),
  chat: obj({ kind: oneOf(['chat'] as const), sessionId }),
  element: obj({ kind: oneOf(['element'] as const), token }),
});

const samples: Check<Uint8Array> = (value, name) => {
  const data = bytes(MAX_SPEECH_PUSH_BYTES)(value, name);
  if (data.byteLength % 4 !== 0) throw new AppFailure('invalid-argument', `${name} must be 32-bit floats`);
  return data;
};

const baseUrl = str({ min: 1, max: 2048, trim: true });
const link = str({ min: 1, max: 8192 });
const providerKey = { key: optional(str({ min: 1, max: 512, trim: true })) };
const compatibleId = str({ max: 16 });

const tabId = str({ max: 16, pattern: /^tab\d{1,9}$/ });
const coord = int(-100_000, 100_000);
const area: Check<Rect> = obj({ x: coord, y: coord, width: int(0, 100_000), height: int(0, 100_000) });
const emulation: Check<Emulation> = obj({
  device: str({ min: 1, max: 40, pattern: /^[a-z0-9-]+$/ }),
  width: int(MIN_VIEWPORT, MAX_VIEWPORT),
  height: int(MIN_VIEWPORT, MAX_VIEWPORT),
  landscape: bool,
  colorScheme: oneOf(COLOR_SCHEMES),
  network: oneOf(NETWORKS),
  cpu: intOf(CPU_RATES) as Check<Emulation['cpu']>,
});
const tab = obj({ sessionId, tabId });

const modelChoice = { model: optional(modelRef), effort: optional(thinkingLevel) };
const agentPatch = patchOf(AGENT_FIELDS);

export function createHandlers(d: ApiDeps): Handlers {
  const projects = new ProjectRegistry(d.settings, d.index, d.places);
  /** A project folder the user picked or that has sessions. */
  const knownProject: Check<string> = (value, name) => projects.resolve(absPath(value, name));
  /** A project folder, or the folder a worktree session or a session without a project folder works in (saved or not). */
  const workFolder: Check<string> = (value, name) => {
    const folder = absPath(value, name);
    const own = d.sessions.list().find((s) => (s.worktree || s.kind === 'nofolder') && samePath(s.cwd, folder));
    return own ? own.cwd : projects.resolve(folder);
  };
  const session = obj({ sessionId });
  const agentState = () => ({ values: d.settings.agent(), defaults: { ...AGENT_DEFAULTS } });
  /** Saved before the model list is fetched, which may need it. */
  const changeKey = async (provider: string, key: string | undefined) => {
    if (key) await d.secrets.set(provider, key);
  };
  /** After a provider was connected: a default model whose own provider is not makes way for one of its models. */
  const connected = async (provider: string) => {
    const current = d.settings.get().defaultModel;
    if (!d.secrets.hasKey(parseModelRef(current).provider)) {
      await d.settings.update({ defaultModel: connectedModel(current, d.catalog.state.models, (p) => p === provider) });
    }
    return { secrets: await d.secrets.status(), settings: d.settings.get() };
  };
  /** Removes an added provider with its key, and gives way to another default model when it was one of its models. */
  const removeProvider = async (provider: string, remove: () => Promise<CatalogState>) => {
    // First: the removal restarts the provider's sessions on the default model.
    if (parseModelRef(d.settings.get().defaultModel).provider === provider) {
      const defaultModel = connectedModel(DEFAULT_MODEL, d.catalog.state.models, (p) => p !== provider && d.secrets.hasKey(p));
      await d.settings.update({ defaultModel });
    }
    const catalog = await remove();
    await d.secrets.remove(provider);
    return { catalog, secrets: await d.secrets.status(), settings: d.settings.get() };
  };

  return {
    'system.info': on(none, async () => d.systemInfo()),
    'system.revealDataFolder': on(none, async () => {
      await d.revealDataFolder();
      return null;
    }),
    'system.openExternal': on(obj({ url: link }), async ({ url }) => {
      if (!isWebUrl(url)) throw new AppFailure('invalid-argument', 'url must be an http(s) URL without credentials');
      // The parsed form: what the browser gets is exactly what was checked.
      await d.openExternal(new URL(url).href);
      return null;
    }),
    'updates.state': on(none, async () => d.updates.state),
    'updates.check': on(none, async () => {
      await d.updates.check();
      return null;
    }),
    'updates.cancel': on(none, async () => {
      d.updates.cancel();
      return null;
    }),
    'updates.install': on(none, async () => {
      await d.updates.install();
      return null;
    }),
    'clipboard.writeText': on(obj({ text: str({ max: CLIPBOARD_MAX_CHARS }) }), async ({ text }) => {
      await d.writeClipboard(text);
      return null;
    }),

    'sessions.list': on(none, async () => ({ sessions: d.sessions.list(), projects: await projects.infos() })),
    'sessions.search': on(obj({ query: str({ max: 500 }), limit: optional(int(1, 200)) }), async (a) => d.index.search(a.query, a.limit ?? 50)),
    'sessions.open': on(session, async (a) => d.sessions.open(a.sessionId)),
    'sessions.create': on(obj({ projectPath: knownProject, ...modelChoice }), async ({ projectPath, ...model }) => d.sessions.create(projectPath, model)),
    'sessions.createNoFolder': on((value, name) => obj(modelChoice)(value ?? {}, name), async (model) => d.sessions.createNoFolder(model)),
    'sessions.close': on(session, async (a) => {
      await d.sessions.close(a.sessionId);
      return null;
    }),
    'sessions.rename': on(obj({ sessionId, name: str({ min: 1, max: 200, trim: true }) }), async (a) => {
      await d.sessions.rename(a.sessionId, a.name);
      return null;
    }),
    'sessions.delete': on(obj({ sessionIds: arrayOf(sessionId, 10_000) }), async (a) => {
      await d.sessions.delete(a.sessionIds);
      d.browser.closeSessions(a.sessionIds);
      return null;
    }),
    'sessions.worktreeLoss': on(obj({ sessionIds: arrayOf(sessionId, 10_000) }), async (a) => d.sessions.worktreeLoss(a.sessionIds)),
    'sessions.fork': on(obj({ sessionId, entryId }), async (a) => d.sessions.fork(a.sessionId, a.entryId)),
    'sessions.entries': on(obj({ sessionId, since: optional(entryId) }), async (a) => d.sessions.entries(a.sessionId, a.since)),

    'sessions.saved': on(session, async (a) => d.sessions.saved(a.sessionId)),

    'turn.prompt': on(
      obj({ sessionId, text: str({ max: 1_000_000 }), attachments: optional(arrayOf(attachment, 50)), worktree: optional(bool), sandbox: optional(bool) }),
      async (a) => {
        if (!a.text.trim() && !a.attachments?.length) throw new AppFailure('invalid-argument', 'empty prompt');
        return d.sessions.prompt(a.sessionId, a.text, a.attachments ?? [], { worktree: a.worktree === true, sandbox: a.sandbox === true });
      },
    ),
    // As long as a message with its attachments can get.
    'turn.setQueueMode': on(obj({ sessionId, text: str({ max: 20_000_000 }), mode: oneOf(['steer', 'followUp']) }), async (a) => {
      await d.sessions.setQueueMode(a.sessionId, a.text, a.mode);
      return null;
    }),
    'turn.dequeue': on(obj({ sessionId, text: str({ max: 20_000_000 }), mode: oneOf(['steer', 'followUp']) }), (a) => d.sessions.dequeue(a.sessionId, a.text, a.mode)),
    'turn.abort': on(session, async (a) => {
      await d.sessions.abort(a.sessionId);
      return null;
    }),
    'turn.compact': on(obj({ sessionId, instructions: optional(str({ max: 10_000 })) }), async (a) => {
      await d.sessions.compact(a.sessionId, a.instructions);
      return null;
    }),
    'turn.setModel': on(obj({ sessionId, model: modelRef }), async (a) => d.sessions.setModel(a.sessionId, a.model)),
    'turn.setEffort': on(obj({ sessionId, level: thinkingLevel }), async (a) => d.sessions.setEffort(a.sessionId, a.level)),
    'turn.state': on(session, async (a) => d.sessions.state(a.sessionId)),
    'turn.stats': on(session, async (a) => d.sessions.stats(a.sessionId)),
    'turn.commands': on(session, async (a) => d.sessions.commands(a.sessionId)),
    'turn.respondUi': on(
      obj({ sessionId, id: str({ min: 1, max: 128 }), value: optional(str({ max: 1_000_000 })), confirmed: optional(bool), cancelled: optional(bool) }),
      async ({ sessionId: target, ...response }) => {
        d.sessions.respondUi(target, response);
        return null;
      },
    ),

    'models.list': on(none, async () => d.catalog.state),
    'models.refresh': on(none, async () => (await d.catalog.refresh()).state),
    'models.refreshProvider': on(obj({ provider: str({ min: 1, max: 64 }) }), (a) => d.catalog.refreshProvider(a.provider)),

    'llama.save': on(obj({ baseUrl, ...providerKey }), async (a) => {
      const input = d.catalog.prepareLlama({ baseUrl: a.baseUrl });
      await changeKey(LLAMA_CPP, a.key);
      return { catalog: await d.catalog.saveLlama(input), ...await connected(LLAMA_CPP) };
    }),
    'llama.refresh': on(none, () => d.catalog.refreshLlama()),
    'llama.load': on(obj({ id: str({ min: 1, max: 256 }) }), (a) => d.catalog.loadLlama(a.id)),
    'llama.remove': on(none, () => removeProvider(LLAMA_CPP, () => d.catalog.removeLlama())),
    'compatible.save': on(obj({ id: optional(compatibleId), name: str({ min: 1, max: 64, trim: true }), baseUrl, ...providerKey }), async ({ id, key, ...rest }) => {
      const prepared = d.catalog.prepareCompatible(rest, id);
      await changeKey(prepared.id, key);
      return { id: prepared.id, catalog: await d.catalog.saveCompatible(prepared.id, prepared.input), ...await connected(prepared.id) };
    }),
    // The settings' content is checked by the catalog (src/main/catalog/added.ts `cleanSettings`).
    'compatible.settings': on(obj({ id: compatibleId, settings: jsonObject(MAX_SETTINGS_BYTES) }), (a) => d.catalog.setCompatibleSettings(a.id, a.settings)),
    'compatible.remove': on(obj({ id: compatibleId }), ({ id }) => removeProvider(id, () => d.catalog.removeCompatible(id))),

    'secrets.status': on(none, () => d.secrets.status()),
    'secrets.set': on(obj({ provider: str({ max: 64 }), key: str({ min: 1, max: 512, trim: true }) }), async (a) => {
      // Added providers get their keys with `llama.save` and `compatible.save`.
      if (isAddedProvider(a.provider)) throw new AppFailure('not-found', `unknown provider ${a.provider}`);
      await d.secrets.set(a.provider, a.key);
      return connected(a.provider);
    }),
    'secrets.remove': on(obj({ provider: str({ max: 64 }) }), async (a) => {
      await d.secrets.remove(a.provider);
      return d.secrets.status();
    }),

    'mcp.list': on(none, async () => d.mcp.list()),
    'mcp.import': on(obj({ json: str({ min: 1, max: MAX_MCP_IMPORT }) }), (a) => d.mcp.import(a.json)),
    'mcp.setEnabled': on(obj({ name: str({ max: 64, pattern: MCP_SERVER_NAME }), enabled: bool }), (a) => d.mcp.setEnabled(a.name, a.enabled)),
    'mcp.check': on(obj({ name: str({ max: 64, pattern: MCP_SERVER_NAME }) }), async (a) => d.checkMcp(await d.mcp.launchServer(a.name))),
    'mcp.remove': on(obj({ name: str({ max: 64, pattern: MCP_SERVER_NAME }) }), (a) => d.mcp.remove(a.name)),

    'settings.get': on(none, async () => d.settings.get()),
    'settings.set': on(patchOf(SETTINGS_FIELDS), (patch) => d.settings.update(patch)),
    'agentSettings.get': on(none, async () => agentState()),
    'agentSettings.set': on(agentPatch, async (patch) => {
      if (patch.sandboxGithub && !(await d.sandbox.githubToken())) throw new AppFailure('github-login', 'gh is not installed or not logged in to github.com');
      await d.settings.updateAgent(patch);
      return agentState();
    }),
    'agentSettings.reset': on(none, async () => {
      await d.settings.updateAgent(null);
      return agentState();
    }),

    'projects.pick': on(none, async () => {
      const folder = await d.pickFolder();
      if (!folder) return null;
      return projects.info(await projects.remember(folder));
    }),
    'projects.commands': on(obj({ path: nullable(knownProject) }), (a) => d.sessions.commandsIn(a.path)),
    'projects.setTrust': on(obj({ path: knownProject, trusted: bool }), async (a) => {
      await d.settings.setTrust(a.path, a.trusted);
      return projects.info(a.path);
    }),
    'projects.git': on(obj({ path: workFolder }), async (a) => gitInfo(a.path)),
    'projects.openTerminal': on(obj({ path: workFolder }), async (a) => {
      await d.openTerminal(a.path);
      return null;
    }),

    'sandbox.status': on(none, () => d.sandbox.status()),
    'sandbox.reset': on(session, async (a) => {
      await d.sessions.resetSandbox(a.sessionId);
      return null;
    }),

    'files.list': on(obj({ projectPath: workFolder, query: optional(str({ max: 500 })), limit: optional(int(1, 500)) }), async (a) => d.files.list(a.projectPath, a.query ?? '', a.limit ?? 50)),
    'files.pickAttachments': on(none, async () => {
      const files = await d.pickFiles();
      return d.files.register(files);
    }),
    'files.addAttachments': on(obj({ files: arrayOf(obj({ name: str({ max: 1024 }), data: bytes(MAX_ATTACHMENT_BYTES) }), MAX_ATTACHMENTS) }), async (a) => d.files.add(a.files)),
    'files.discardAttachment': on(obj({ token: str({ max: 64 }) }), async (a) => {
      d.files.discard(a.token);
      return null;
    }),

    'speech.start': on(obj({ guess: oneOf(DETECTED_LANGUAGES) }), async (a) => {
      await d.speech.start(a.guess);
      return null;
    }),
    'speech.push': on(obj({ audio: samples }), (a) => d.speech.push(a.audio)),
    'speech.finish': on(none, () => d.speech.finish()),
    'speech.cancel': on(none, async () => {
      await d.speech.cancel();
      return null;
    }),

    'checkpoints.revert': on(obj({ sessionId, checkpointIds: arrayOf(str({ min: 1, max: 4096 }), 1000), force: optional(bool) }), async (a) => ({ conflicts: await d.checkpoints.revert(a.sessionId, a.checkpointIds, a.force === true) })),

    'changes.list': on(obj({ sessionId, scope: oneOf(CHANGE_SCOPES), ref: optional(gitRef) }), (a) => d.changes.list(a.sessionId, a.scope, a.ref)),
    'changes.refs': on(obj({ sessionId, base: optional(gitRef) }), (a) => d.changes.refs(a.sessionId, a.base)),
    'changes.text': on(obj({ sessionId, scope: oneOf(CHANGE_SCOPES), id: str({ min: 1, max: 4096 }), ref: optional(gitRef) }), (a) => d.changes.text(a.sessionId, a.scope, a.id, a.ref)),
    'changes.reveal': on(obj({ sessionId, file: absPath }), async (a) => {
      d.revealFile(await d.changes.inside(a.sessionId, a.file));
      return null;
    }),
    'changes.open': on(obj({ sessionId, file: absPath }), async (a) => {
      await d.openInEditor(await d.changes.inside(a.sessionId, a.file));
      return null;
    }),

    'subagents.list': on(session, async (a) => d.subagents.list(a.sessionId)),
    'subagents.stop': on(obj({ sessionId, id: subagentId }), async (a) => d.subagents.stop(a.sessionId, a.id)),
    'subagents.send': on(obj({ sessionId, id: subagentId, message: str({ min: 1, max: 1_000_000, trim: true }) }), async (a) => d.subagents.send(a.sessionId, a.id, a.message)),
    'subagents.entries': on(obj({ file: absPath, from: optional(int(0, Number.MAX_SAFE_INTEGER)) }), async (a) => d.subagents.entries(a.file, a.from ?? 0)),

    'processes.list': on(session, async (a) => d.processes.list(a.sessionId)),
    'processes.stop': on(obj({ sessionId, id: processId }), async (a) => d.processes.stop(a.sessionId, a.id)),
    'processes.output': on(obj({ file: absPath, from: optional(int(0, Number.MAX_SAFE_INTEGER)) }), async (a) => d.processes.output(a.file, a.from ?? 0)),

    // Read from the file, so a session without a running process shows its list too.
    'tasks.list': on(session, async (a) => parseTaskList(await readJson(taskListFile(d.sessions.sessionsDirOf(a.sessionId), a.sessionId)))?.tasks ?? []),

    'browser.state': on(session, async (a) => d.browser.state(a.sessionId)),
    'browser.openTab': on(obj({ sessionId, url: optional(str({ min: 1, max: 4096, trim: true })) }), (a) => d.browser.openTab(a.sessionId, a.url ?? null)),
    'browser.closeTab': on(tab, async (a) => d.browser.closeTab(a.sessionId, a.tabId)),
    'browser.selectTab': on(tab, async (a) => d.browser.selectTab(a.sessionId, a.tabId)),
    'browser.navigate': on(obj({ sessionId, tabId, target: str({ min: 1, max: 4096, trim: true }) }), async (a) => d.browser.navigate(a.sessionId, a.tabId, a.target)),
    'browser.setView': on(obj({ sessionId: nullable(sessionId), area: nullable(area) }), async (a) => {
      d.browser.setView(a.sessionId, a.area);
      return null;
    }),
    'browser.emulate': on(obj({ sessionId, tabId, emulation }), (a) => d.browser.emulate(a.sessionId, a.tabId, a.emulation)),
    'browser.pick': on(obj({ sessionId, on: bool }), (a) => d.browser.pick(a.sessionId, a.on)),
    'browser.dialog': on(obj({ sessionId, tabId, accept: bool, text: optional(str({ max: 10_000 })) }), (a) => d.browser.answerDialog(a.sessionId, a.tabId, a.accept, a.text)),
    'browser.removeMocks': on(obj({ sessionId, tabId, pattern: optional(str({ max: 2000 })) }), (a) => d.browser.removeMocks(a.sessionId, a.tabId, a.pattern)),
    'browser.openExternal': on(tab, async (a) => {
      await d.browser.openExternal(a.sessionId, a.tabId);
      return null;
    }),
    'browser.devtools': on(tab, async (a) => {
      d.browser.devtools(a.sessionId, a.tabId);
      return null;
    }),
    'browser.clearData': on(none, async () => {
      await d.browser.clearData();
      return null;
    }),
    'browser.discardElement': on(obj({ token }), async (a) => {
      d.browser.discardElement(a.token);
      return null;
    }),
  };
}

export async function toResult<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await run());
  } catch (error) {
    if (error instanceof AppFailure) return { ok: false, error: error.error };
    console.error('nullcode: call failed', error);
    return fail('internal', errorMessage(error));
  }
}

export function dispatch<T>(handler: Handler<T>, arg: unknown): Promise<Result<T>> {
  return toResult(() => handler.run(handler.check(arg, 'arg') as never));
}
