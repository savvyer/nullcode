/**
 * Sessions on top of the pi host: which pi process runs which session, how it is launched
 * (project vs folderless chat, model, trust, codemode, keys, PATH), and the session-level
 * operations of the bridge (open, create, fork, prompt, model and effort, restart on settings or
 * key changes). Emits the bridge events of running sessions.
 *
 * One pi process per open session, without a limit on their number. A process that is not busy
 * stops after the idle timeout of the app settings (src/main/sessions/idle.ts) and is "parked": the
 * next call on its session starts pi again from the session file (or, for a session without a
 * file yet, with the same `--session-id`), so the renderer keeps its view and only sees the
 * status go `stopped` → `starting` → `idle`. A busy process is never stopped.
 *
 * Worktrees (src/main/worktrees.ts): the first prompt of a project session may move it into a git
 * worktree of its own. The process restarts there with the same `--session-id` before the prompt,
 * so the session file is written with the worktree as its cwd. Deleting the last session of a
 * worktree removes it with its branch, in any state (`WorktreeStore.remove`); `sweepWorktrees` does
 * the same at startup for worktrees no session uses. A subagent's worktree (pi-extensions/subagents.ts)
 * belongs to its top-level session and goes with it.
 *
 * While a session's process starts, restarts or moves, `#starting` holds the start: calls on the
 * session wait for it rather than reach a process that is stopping.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { sessionDataDir } from '../session-paths.ts';
import { modelRef, parseModelRef, providerById, type EventMap, type GitBashStatus, type OpenedSession, type PromptAttachment, type SessionRunStatus, type SessionSummary } from '../../shared/api.ts';
import { Emitter } from '../../shared/emitter.ts';
import { AppFailure, errorMessage, type Result } from '../../shared/errors.ts';
import { planFork } from '../../shared/fork.ts';
import type { PiEvent, PiSessionStats, PiSlashCommand, PiState, SessionEntry, ThinkingLevel } from '../../shared/pi-types.ts';
import type { ModelCatalog } from '../catalog/catalog.ts';
import { FILE_LIMITS, type FileService } from '../files.ts';
import { isPathInside, pathKey, samePath } from '../fs-util.ts';
import { PiHost, type PiProcess } from '../pi/host.ts';
import { buildPiArgs, buildPiEnv, type LaunchModel, type LaunchSpec } from '../pi/launch.ts';
import type { PiCommandMap } from '../pi/rpc-client.ts';
import type { SecretStore } from '../secrets.ts';
import { piSettingsPatch, writePiSettings, type AppSettingsStore } from '../settings.ts';
import { wantsWorktree, worktreeName } from '../../shared/worktrees.ts';
import { gitInfo, type WorktreeRef, type WorktreeStore } from '../worktrees.ts';
import { idleExpired, idleTimeoutMs, nextIdleCheck } from './idle.ts';
import type { SessionIndex } from './session-index.ts';

/** Everything the service needs from the app. */
export interface SessionServiceDeps {
  host: PiHost;
  index: SessionIndex;
  /** App and Agent settings; their `changed` events drive settings sync, restarts and the idle timer. */
  settings: AppSettingsStore;
  files: FileService;
  /** Keys for pi's environment and whether one exists; `changed` restarts pi processes. */
  secrets: Pick<SecretStore, 'envKeys' | 'hasKey' | 'on'>;
  /** Model lookup for validation; `modelsJsonChanged` restarts pi processes. */
  catalog: Pick<ModelCatalog, 'find' | 'on'>;
  gitBash: () => GitBashStatus;
  /** Data paths in realpath form (backend.ts), as pi reports cwds and session files. */
  paths: { agentDir: string; sessionsDir: string; chatsDir: string; worktreesDir: string };
  /** Session worktrees in `<userData>/worktrees`. */
  worktrees: WorktreeStore;
  resources: { piEntry: string; extensions: string[]; binDir: string | null };
  /** Runtime for pi: Electron in Node mode (`piRuntime`: the helper on macOS), or node in tests. */
  nodePath: string;
  baseEnv: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** Time source and timer of the idle policy (tests pass a fake clock). */
  clock?: Clock;
}

/** Time source of the idle policy. */
export interface Clock {
  now(): number;
  /** Runs `fn` after `ms`; the returned function cancels it. The timer must not keep the process alive. */
  setTimeout(fn: () => void, ms: number): () => void;
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** Internal slash commands of our extensions; hidden from the UI. */
const INTERNAL_COMMAND = /^nc-/;

/** Model and effort of a new session; unset fields come from the settings. */
interface ModelChoice { model?: string; effort?: ThinkingLevel }



/** What the service keeps per running process. */
interface ProcRecord {
  /** How the process was launched (the base of its restart). */
  spec: LaunchSpec;
  /** Clock time of the last use (idle policy). */
  lastActive: number;
  /** Restart once the running turn settles (settings changed while streaming). */
  restartPending: boolean;
}

/**
 * Throws `busy` while a turn runs or a subagent works: commands that replace the session (which
 * ends its subagents) or touch its files need an idle agent.
 * @param proc The session's process.
 * @param what What needs the idle agent, for the message.
 */
export function requireIdle(proc: PiProcess, what: string): void {
  if (proc.busy) throw new AppFailure('busy', `stop the agent${proc.streaming ? '' : '\'s subagents'} before ${what}`);
}

/** Sessions service. */
export class SessionService extends Emitter<EventMap> {
  readonly #d: SessionServiceDeps;
  readonly #clock: Clock;
  readonly #procs = new Map<PiProcess, ProcRecord>();
  /** Session starts in progress, so concurrent opens share one process. */
  #starting = new Map<string, Promise<PiProcess>>();
  /** How to start sessions whose process was stopped while idle or crashed, by session id. */
  #parked = new Map<string, LaunchSpec>();
  #cancelIdleTimer: (() => void) | null = null;
  /** Parent of branches that have no file yet (a fork at the first user message), for the sidebar tree. */
  #forkParents = new Map<string, string>();
  #sweeping: Promise<void> | null = null;
  /** Restarts after a settings, key or model list change; session calls wait for it. */
  #reconfiguring: Promise<void> = Promise.resolve();

  constructor(deps: SessionServiceDeps) {
    super();
    this.#d = deps;
    this.#clock = deps.clock ?? realClock;
    deps.host.on('event', ({ process, event }) => this.#onEvent(process, event));
    deps.host.on('status', ({ process }) => {
      // An expected exit (close, idle stop, restart, quit) ends the record; a crash parks it below.
      if (process.phase === 'exited' && process.stopping) this.#procs.delete(process);
      this.#onStatus(process);
    });
    deps.host.on('state', ({ process }) => {
      if (process.state) this.emit('session.state', { sessionId: process.state.sessionId, state: process.state });
    });
    deps.host.on('crashed', ({ process, code, signal, stderr }) => {
      const sessionId = process.sessionId;
      this.#retire(process, true);
      if (sessionId) this.emit('pi.crashed', { sessionId, code, signal, stderr: stderr.slice(-4000) });
    });
    deps.index.on('changed', () => {
      for (const id of this.#forkParents.keys()) if (deps.index.get(id)) this.#forkParents.delete(id);
      this.emit('sessions.changed', {});
    });
    deps.settings.on('changed', ({ parts }) => {
      // Trust and Agent values are launch flags or settings pi reads at startup; the defaults only
      // matter for pi's own new sessions, so running sessions keep their --model.
      if (parts.includes('agent') || parts.includes('trust')) this.#reconfigure();
      else if (parts.includes('defaultModel') || parts.includes('defaultEffort')) void this.syncPiSettings().catch((error: unknown) => console.error(`nullcode: pi settings sync failed: ${errorMessage(error)}`));
      if (parts.includes('idleStopMinutes')) this.armIdle();
    });
    deps.secrets.on('changed', () => this.#reconfigure());
    deps.catalog.on('modelsJsonChanged', () => this.#reconfigure());
  }

  /** The running process of a session, if any. */
  processOf(sessionId: string): PiProcess | undefined {
    return this.#d.host.processes.find((p) => p.sessionId === sessionId && p.phase === 'ready');
  }

  /** `processOf` that also counts as a use of the process (idle policy). */
  #used(sessionId: string): PiProcess | undefined {
    const proc = this.processOf(sessionId);
    if (proc) this.#touch(proc);
    return proc;
  }

  /**
   * Run state of a session.
   * @param sessionId Session id.
   * @returns `stopped`, `starting`, `idle` or `streaming`.
   */
  status(sessionId: string): SessionRunStatus {
    return this.#statusOf(sessionId, this.processOf(sessionId));
  }

  #statusOf(sessionId: string, proc: PiProcess | undefined): SessionRunStatus {
    if (this.#starting.has(sessionId)) return 'starting';
    if (!proc) return 'stopped';
    return proc.streaming ? 'streaming' : 'idle';
  }

  /**
   * Sidebar list: sessions on disk plus running sessions that have no file yet.
   * @returns Summaries, newest first.
   */
  list(): SessionSummary[] {
    const running = new Map<string, PiProcess>();
    for (const proc of this.#d.host.processes) if (proc.phase === 'ready' && proc.sessionId) running.set(proc.sessionId, proc);
    const out: SessionSummary[] = this.#d.index.list().map((s) => ({
      id: s.id,
      title: s.name ?? s.firstMessage ?? '',
      name: s.name,
      firstMessage: s.firstMessage,
      cwd: s.cwd,
      project: s.project,
      worktree: s.worktree,
      kind: s.kind,
      parentId: s.parentId,
      createdAt: s.createdAt,
      modifiedAt: s.modifiedAt,
      messageCount: s.messageCount,
      model: s.model,
      thinkingLevel: s.thinkingLevel,
      persisted: true,
      status: this.#statusOf(s.id, running.get(s.id)),
    }));
    const listed = new Set(out.map((s) => s.id));
    const unsaved = (id: string, name: string | null, spec: LaunchSpec, model: SessionSummary['model'], thinkingLevel: ThinkingLevel | null) => {
      const now = new Date().toISOString();
      listed.add(id);
      out.unshift({ id, title: name ?? '', name, firstMessage: null, cwd: spec.cwd, project: spec.worktree?.project ?? spec.cwd, worktree: spec.worktree ? { root: spec.worktree.root, branch: spec.worktree.branch } : null, kind: spec.kind, parentId: this.#forkParents.get(id) ?? null, createdAt: now, modifiedAt: now, messageCount: 0, model, thinkingLevel, persisted: false, status: this.#statusOf(id, running.get(id)) });
    };
    for (const [proc, rec] of this.#procs) {
      const state = proc.state;
      if (!state || listed.has(state.sessionId)) continue;
      unsaved(state.sessionId, state.sessionName ?? null, rec.spec, state.model ? { provider: state.model.provider, id: state.model.id } : null, state.thinkingLevel);
    }
    for (const [id, spec] of this.#parked) {
      if (!listed.has(id)) unsaved(id, null, spec, { provider: spec.model.provider, id: spec.model.id }, spec.model.level);
    }
    return out;
  }

  /**
   * Starts (or reuses) the process of a saved session and returns its transcript.
   * @param sessionId Session id.
   * @returns State and entries.
   */
  async open(sessionId: string): Promise<OpenedSession> {
    const proc = await this.#ensure(sessionId);
    return this.#opened(proc);
  }

  /**
   * Starts a new session in a project folder.
   * @param projectPath Absolute folder (must exist).
   * @param model Optional model (`provider/id`) and effort; defaults from settings.
   * @returns The new session (not on disk until the first message).
   */
  async create(projectPath: string, model: ModelChoice = {}): Promise<OpenedSession> {
    const cwd = await this.#projectDir(projectPath);
    const proc = await this.#spawn(this.#spec('project', cwd, this.#model(model), null));
    return this.#opened(proc);
  }

  /**
   * Starts a folderless chat in a new empty folder under userData (no tools, skills or context files).
   * @param model Optional model (`provider/id`) and effort.
   * @returns The new session.
   */
  async createChat(model: ModelChoice = {}): Promise<OpenedSession> {
    const cwd = path.join(this.#d.paths.chatsDir, randomUUID());
    await mkdir(cwd, { recursive: true });
    const proc = await this.#spawn(this.#spec('chat', cwd, this.#model(model), null));
    return this.#opened(proc);
  }

  /**
   * Stops a session's process.
   * @param sessionId Session id.
   */
  async close(sessionId: string): Promise<void> {
    this.#parked.delete(sessionId);
    const proc = this.processOf(sessionId);
    if (proc) await this.#d.host.stop(proc);
  }

  /** Renames a session (pi `set_session_name`). */
  async rename(sessionId: string, name: string): Promise<void> {
    const proc = await this.#ensure(sessionId);
    unwrap(await proc.request('set_session_name', { name }));
    await this.#refreshIndex(proc);
  }

  /**
   * Deletes sessions for good: stops their pi processes (a running turn too), removes their
   * transcripts and data folders (src/shared/session-data.ts) and, for folderless chats, their
   * folder under chatsDir. Unknown ids are skipped.
   * @param sessionIds Session ids.
   */
  async delete(sessionIds: readonly string[]): Promise<void> {
    // A restart in progress would start the sessions again after they were stopped here.
    await this.#reconfiguring;
    const results = await Promise.all(sessionIds.map((sessionId) => this.#deleteOne(sessionId)));
    const files = results.flatMap((r) => (r.file ? [r.file] : []));
    // An unsaved session has no file, so no index change announces that it is gone.
    const changed = await this.#d.index.refresh(files.length ? files : undefined);
    // A chat's folder and a worktree go with their last session: branches of a session share them.
    const gone = new Set(sessionIds);
    const inUse = new Set(this.list().filter((s) => !gone.has(s.id)).flatMap((s) => [pathKey(s.cwd), ...(s.worktree ? [pathKey(s.worktree.root)] : [])]));
    const owned = new Map(results.flatMap((r) => (r.owned && !inUse.has(pathKey(r.owned.root)) ? [[pathKey(r.owned.root), r.owned] as const] : [])));
    // Subagent worktrees first: one made from the session's own worktree runs its git there.
    await this.#removeWorktrees((await this.#d.worktrees.all()).filter((ref) => ref.owner !== null && gone.has(ref.owner)));
    await Promise.all([...owned.values()].map(async ({ root, worktree }) => {
      if (!worktree) return rm(root, { recursive: true, force: true });
      const refused = await this.#d.worktrees.remove(worktree);
      if (refused) console.error(`nullcode: removing worktree ${root}: ${refused}`);
    }));
    if (!changed) this.emit('sessions.changed', {});
  }

  /**
   * Removes the worktrees no session uses (left by a crash or by an older version, which kept
   * worktrees with changes), as deleting their last session would have. Runs at startup, after the
   * index has loaded and before any bridge call, so no session is moving into a worktree meanwhile.
   */
  async sweepWorktrees(): Promise<void> {
    const all = await this.#d.worktrees.all();
    const sessions = this.list();
    const ids = new Set(sessions.map((s) => s.id));
    const inUse = new Set(sessions.flatMap((s) => (s.worktree ? [pathKey(s.worktree.root)] : [])));
    const unused = all.filter((ref) => (ref.owner !== null ? !ids.has(ref.owner) : !inUse.has(pathKey(ref.root))));
    // Subagent worktrees first: one made from a session's worktree runs its git there.
    await this.#removeWorktrees(unused.filter((ref) => ref.owner !== null));
    await this.#removeWorktrees(unused.filter((ref) => ref.owner === null));
  }

  /** Removes worktrees one after another (they may share a repository), logging what git refused. */
  async #removeWorktrees(refs: readonly WorktreeRef[]): Promise<void> {
    for (const ref of refs) {
      const refused = await this.#d.worktrees.remove(ref);
      if (refused) console.error(`nullcode: removing worktree ${ref.root}: ${refused}`);
    }
  }

  /** Stops one session and removes its file; returns the file and the folder it owns: a chat's own folder or its worktree. */
  async #deleteOne(sessionId: string): Promise<{ file: string | null; owned: { root: string; worktree: WorktreeRef | null } | null }> {
    await this.#starting.get(sessionId)?.catch(() => {});
    const proc = this.processOf(sessionId);
    const spec = (proc && this.#procs.get(proc)?.spec) ?? this.#parked.get(sessionId);
    const saved = this.#d.index.get(sessionId);
    const file = proc?.state?.sessionFile ?? saved?.file;
    this.#parked.delete(sessionId);
    this.#forkParents.delete(sessionId);
    if (proc) {
      this.#procs.delete(proc);
      await this.#d.host.stop(proc);
    }
    const kind = saved?.kind ?? spec?.kind;
    const cwd = saved?.cwd ?? spec?.cwd;
    // A chat's own folder lies strictly inside chatsDir, never chatsDir itself.
    const chatDir = kind === 'chat' && cwd && isPathInside(this.#d.paths.chatsDir, cwd) && !samePath(cwd, this.#d.paths.chatsDir) ? cwd : null;
    const worktree = kind === 'project' && cwd ? this.#d.worktrees.of(cwd) : null;
    const owned = chatDir ? { root: chatDir, worktree: null } : worktree ? { root: worktree.root, worktree } : null;
    // Tasks, subagents and checkpoints; a branch that reverts a change made before it branched off finds the old content gone.
    await rm(sessionDataDir(this.#d.paths.sessionsDir, sessionId), { recursive: true, force: true });
    if (!file || !isPathInside(this.#d.paths.sessionsDir, file)) return { file: null, owned };
    await rm(file, { force: true });
    return { file, owned };
  }

  /**
   * Entries of a session (all branches) and the active leaf.
   * @param sessionId Session id.
   */
  async entries(sessionId: string, since?: string): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
    const proc = await this.#ensure(sessionId);
    return unwrap(await proc.request('get_entries', since ? { since } : {}));
  }

  /**
   * "Branch from here" (src/shared/fork.ts). The process switches to the new session.
   * @param sessionId Session id.
   * @param entryId Clicked user or assistant message.
   * @returns The new session, the mode used and the composer prefill (fork at a user message).
   */
  async fork(sessionId: string, entryId: string): Promise<OpenedSession & { mode: 'fork' | 'clone'; prefill: string | null; parentId: string }> {
    const proc = await this.#ensure(sessionId);
    requireIdle(proc, 'branching');
    const { entries, leafId } = unwrap(await proc.request('get_entries', {}));
    const plan = planFork(entries, leafId, entryId);
    if (plan.mode === 'error') throw new AppFailure(plan.error.code, plan.error.message);
    let prefill: string | null = null;
    if (plan.mode === 'fork') {
      const result = unwrap(await proc.request('fork', { entryId: plan.entryId }));
      if (result.cancelled) throw new AppFailure('cancelled', 'an extension cancelled the fork');
      if (plan.prefill) prefill = result.text;
    } else {
      const result = unwrap(await proc.request('clone', {}));
      if (result.cancelled) throw new AppFailure('cancelled', 'an extension cancelled the clone');
    }
    // No event announces the switch (src/main/pi/pi-rpc.md §6): read the new session id.
    const next = unwrap(await proc.refreshState());
    this.#forkParents.set(next.sessionId, sessionId);
    if (next.sessionId !== sessionId) {
      this.emit('session.replaced', { previousId: sessionId, sessionId: next.sessionId, reason: plan.mode });
      this.emit('session.status', { sessionId, status: 'stopped' });
    }
    this.#onStatus(proc);
    await this.#refreshIndex(proc);
    return { ...(await this.#opened(proc)), mode: plan.mode, prefill, parentId: sessionId };
  }

  /**
   * Sends a prompt (or a slash command) with attachments; while a turn runs, pi queues it as a follow-up.
   * @returns pi's disposition; `no-api-key` when no key is configured.
   */
  async prompt(sessionId: string, text: string, attachments: PromptAttachment[], worktree = false): Promise<{ disposition: 'started' | 'queued' | 'handled' }> {
    const proc = await this.#maybeWorktree(await this.#ensure(sessionId), text, worktree);
    const { spec } = this.#record(proc);
    if (spec.kind === 'project' && this.#d.platform === 'win32' && !this.#d.settings.agent().shellPath) {
      const bash = this.#d.gitBash();
      if (bash.status === 'missing') throw new AppFailure('git-bash-missing', 'Git Bash is required on Windows', { installUrl: bash.installUrl });
    }
    if (attachments.length > 0 && spec.kind === 'chat' && attachments.some((a) => a.kind === 'file')) throw new AppFailure('invalid-argument', 'folderless chats have no project files');
    const { message, images } = await this.#d.files.buildPrompt(text, attachments, {
      cwd: spec.cwd,
      transcript: async (id) => {
        const s = this.#d.index.get(id);
        const body = await this.#d.index.transcript(id, FILE_LIMITS.chatChars);
        return s && body !== null ? { title: s.name ?? s.firstMessage ?? '', text: body } : null;
      },
    });
    const fields: PiCommandMap['prompt']['req'] = { message };
    if (images.length > 0) fields.images = images;
    if (proc.streaming) fields.streamingBehavior = 'followUp';
    return unwrap(await proc.request('prompt', fields));
  }

  /** Aborts the running turn. */
  async abort(sessionId: string): Promise<void> {
    const proc = this.#used(sessionId);
    if (!proc) return;
    unwrap(await proc.request('abort', {}));
  }

  /** Compacts the context now. */
  async compact(sessionId: string, instructions?: string): Promise<void> {
    const proc = await this.#ensure(sessionId);
    unwrap(await proc.request('compact', instructions ? { customInstructions: instructions } : {}));
  }

  /**
   * Switches the model. With a key for its provider pi switches live (`set_model`); without one pi
   * refuses (`Model not found`), so the process restarts with the new `--model`, which works keyless.
   * @param ref `provider/id`.
   * @returns The new state.
   */
  async setModel(sessionId: string, ref: string): Promise<PiState> {
    const info = this.#d.catalog.find(ref);
    if (!info) throw new AppFailure('not-found', `unknown model ${ref}`);
    const proc = await this.#ensure(sessionId);
    if (this.#d.secrets.hasKey(info.provider)) {
      const result = await proc.request('set_model', { provider: info.provider, modelId: info.id });
      if (result.ok) return unwrap(await proc.refreshState());
      if (result.error.code !== 'model-not-found') throw new AppFailure(result.error.code, result.error.message);
    }
    requireIdle(proc, 'switching models');
    const level = proc.state?.thinkingLevel ?? this.#d.settings.get().defaultEffort;
    const next = await this.#restart(proc, { model: { provider: info.provider, id: info.id, level } });
    return next.state!;
  }

  /** Sets the effort (pi clamps it to the model). */
  async setEffort(sessionId: string, level: ThinkingLevel): Promise<PiState> {
    const proc = await this.#ensure(sessionId);
    unwrap(await proc.request('set_thinking_level', { level }));
    return unwrap(await proc.refreshState());
  }

  /** `get_state`. */
  async state(sessionId: string): Promise<PiState> {
    const proc = await this.#ensure(sessionId);
    return unwrap(await proc.refreshState());
  }

  /** `get_session_stats` (context meter). */
  async stats(sessionId: string): Promise<PiSessionStats> {
    return unwrap(await (await this.#ensure(sessionId)).request('get_session_stats', {}));
  }

  /** Slash commands without nullcode's internal ones. */
  async commands(sessionId: string): Promise<PiSlashCommand[]> {
    const { commands } = unwrap(await (await this.#ensure(sessionId)).request('get_commands', {}));
    return commands.filter((c) => !INTERNAL_COMMAND.test(c.name));
  }

  /** Answers an extension dialog. */
  respondUi(sessionId: string, response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): void {
    const proc = this.#used(sessionId);
    if (!proc) throw new AppFailure('not-found', `session ${sessionId} is not running`);
    proc.respondUi(response);
  }

  /**
   * Writes pi's settings.json from the app settings (see src/main/settings.ts).
   * @returns Whether it changed.
   */
  async syncPiSettings(): Promise<boolean> {
    const bash = this.#d.platform === 'win32' ? this.#d.gitBash() : { status: 'not-needed' as const };
    const detected = bash.status === 'found' ? bash.path : null;
    return writePiSettings(path.join(this.#d.paths.agentDir, 'settings.json'), piSettingsPatch(this.#d.settings.get(), this.#d.settings.agent(), detected));
  }

  /**
   * Restarts every process so it re-reads settings.json, models.json and keys: idle ones now,
   * streaming ones when they settle. pi's settings.json is written once for all of them.
   */
  async restartAll(): Promise<void> {
    await this.syncPiSettings();
    await Promise.all(
      [...this.#procs].map(async ([proc, rec]) => {
        if (proc.phase !== 'ready') return;
        // Running subagents live in the process: a restart would end them.
        if (proc.busy) rec.restartPending = true;
        else await this.#restartLogged(proc, true);
      }),
    );
  }

  /** Stops all processes (app quit). */
  async shutdown(): Promise<void> {
    for (const rec of this.#procs.values()) rec.restartPending = false;
    this.#cancelIdleTimer?.();
    this.#cancelIdleTimer = null;
    await this.#d.host.stopAll();
  }

  /**
   * Applies the idle policy now: stops every process that is not busy and has been inactive for
   * the timeout of the app settings, and parks its session. The idle timer calls it; tests too.
   * @returns Resolves when the stopped processes have exited.
   */
  async sweepIdle(): Promise<void> {
    if (this.#sweeping) return this.#sweeping;
    this.#sweeping = (async () => {
      const timeout = idleTimeoutMs(this.#d.settings.get().idleStopMinutes);
      const now = this.#clock.now();
      const expired = idleExpired(this.#candidates(), now, timeout);
      await Promise.all(expired.map(async ({ proc }) => {
        this.#retire(proc, true);
        await this.#d.host.stop(proc);
      }));
    })().finally(() => {
      this.#sweeping = null;
      this.armIdle();
    });
    return this.#sweeping;
  }

  /** Re-arms the idle timer (after a process started or settled, or the timeout setting changed). */
  armIdle(): void {
    this.#cancelIdleTimer?.();
    this.#cancelIdleTimer = null;
    const wait = nextIdleCheck(this.#candidates(), this.#clock.now(), idleTimeoutMs(this.#d.settings.get().idleStopMinutes));
    if (wait !== null) this.#cancelIdleTimer = this.#clock.setTimeout(() => void this.sweepIdle(), wait);
  }

  /**
   * The process of a session, started if needed (used by the checkpoints service).
   * @param sessionId Session id.
   * @returns The ready process.
   */
  async ensure(sessionId: string): Promise<PiProcess> {
    return this.#ensure(sessionId);
  }

  // ---- internals ----

  /**
   * Before the first prompt of a project session: moves it into a worktree of its own when
   * `wantsWorktree` says so. Held as the session's start, so a prompt sent meanwhile waits for the
   * decision instead of making another worktree. A git failure fails the prompt when the user asked
   * for the worktree and is logged otherwise (the session then works in place).
   * @param requested The composer's Worktree checkbox.
   * @returns The process the prompt goes to.
   */
  #maybeWorktree(proc: PiProcess, text: string, requested: boolean): Promise<PiProcess> {
    const { spec } = this.#record(proc);
    const state = proc.state;
    if (spec.kind !== 'project' || spec.worktree || !state || proc.streaming) return Promise.resolve(proc);
    // Another prompt's decision or a restart in flight: decide again on the process it yields
    // (after a move into a worktree that is a no-op).
    const pending = this.#starting.get(state.sessionId);
    if (pending) return pending.then((next) => this.#maybeWorktree(next, text, requested));
    if (state.messageCount > 0 || this.#d.index.get(state.sessionId) || (state.sessionFile && existsSync(state.sessionFile))) return Promise.resolve(proc);
    return this.#hold(state.sessionId, (async () => {
      const git = await gitInfo(spec.cwd);
      if (!git.root || !wantsWorktree(requested, git)) return proc;
      let cwd: string;
      try {
        cwd = await this.#d.worktrees.add(spec.cwd, git.root, worktreeName(text, randomBytes(3).toString('hex')), git.defaultBranch);
      } catch (error) {
        if (requested) throw new AppFailure('worktree-failed', `git could not create the worktree: ${errorMessage(error)}`);
        console.error(`nullcode: no worktree for a session on another branch: ${errorMessage(error)}`);
        return proc;
      }
      const next = await this.#restart(proc, { cwd });
      this.emit('sessions.changed', {});
      return next;
    })());
  }

  /** Holds a start of a session in `#starting` until it settles; calls on the session wait for it. */
  async #hold(sessionId: string, start: Promise<PiProcess>): Promise<PiProcess> {
    this.#starting.set(sessionId, start);
    try {
      return await start;
    } finally {
      if (this.#starting.get(sessionId) === start) this.#starting.delete(sessionId);
    }
  }

  async #opened(proc: PiProcess): Promise<OpenedSession> {
    const [stateResult, entriesResult] = await Promise.all([proc.refreshState(), proc.request('get_entries', {})]);
    const state = unwrap(stateResult);
    const { entries, leafId } = unwrap(entriesResult);
    return { sessionId: state.sessionId, state, entries, leafId };
  }

  #model(choice: ModelChoice): LaunchModel {
    const settings = this.#d.settings.get();
    if (choice.model && !this.#d.catalog.find(choice.model)) throw new AppFailure('not-found', `unknown model ${choice.model}`);
    return { ...parseModelRef(choice.model ?? settings.defaultModel), level: choice.effort ?? settings.defaultEffort };
  }

  async #projectDir(projectPath: string): Promise<string> {
    let resolved: string;
    try {
      resolved = await realpath(projectPath);
    } catch {
      throw new AppFailure('not-found', `folder ${projectPath} does not exist`);
    }
    if (!(await stat(resolved)).isDirectory()) throw new AppFailure('invalid-argument', `${projectPath} is not a folder`);
    if (isPathInside(this.#d.paths.chatsDir, resolved)) throw new AppFailure('invalid-argument', 'folderless chat folders are not projects');
    return resolved;
  }

  #spec(kind: LaunchSpec['kind'], cwd: string, model: LaunchSpec['model'], session: LaunchSpec['session']): LaunchSpec {
    const agent = this.#d.settings.agent();
    const worktree = kind === 'project' ? this.#d.worktrees.of(cwd) : null;
    let trust: LaunchSpec['trust'] = 'none';
    // A worktree's `.pi/` is the project's own, so the project's trust decision covers it.
    if (kind === 'project' && existsSync(path.join(cwd, '.pi'))) trust = this.#d.settings.trustOf(worktree?.project ?? cwd) === 'trusted' ? 'approve' : 'deny';
    return {
      kind, cwd, model, session, sessionDir: this.#d.paths.sessionsDir, trust, codemode: kind === 'project' && agent.codemode !== 'off', extensions: this.#d.resources.extensions,
      ...(worktree ? { worktree: { root: worktree.root, branch: worktree.branch, project: worktree.project } } : {}),
    };
  }

  /** Starts a process; `synced`: pi's settings.json was just written (by `restartAll`). */
  async #spawn(spec: LaunchSpec, synced = false): Promise<PiProcess> {
    if (!synced) await this.syncPiSettings();
    const env = buildPiEnv({
      base: this.#d.baseEnv,
      agentDir: this.#d.paths.agentDir,
      sessionsDir: this.#d.paths.sessionsDir,
      worktreesDir: this.#d.paths.worktreesDir,
      binDir: this.#d.resources.binDir,
      apiKeys: await this.#d.secrets.envKeys(),
      platform: this.#d.platform,
      // Chats have only the web tools, so no subagents.
      subagentDepth: spec.kind === 'project' ? this.#d.settings.agent().subagentDepth : 0,
      web: this.#d.settings.agent().webTools,
    });
    const proc = unwrap(await this.#d.host.start({ nodePath: this.#d.nodePath, entry: this.#d.resources.piEntry, args: buildPiArgs(spec), env, cwd: spec.cwd }));
    if (proc.sessionId) this.#parked.delete(proc.sessionId);
    this.#procs.set(proc, { spec, lastActive: this.#clock.now(), restartPending: false });
    this.armIdle();
    this.#onStatus(proc);
    return proc;
  }

  /** The record of a process this service started. */
  #record(proc: PiProcess): ProcRecord {
    const rec = this.#procs.get(proc);
    if (!rec) throw new AppFailure('pi-exited', 'the pi process of this session has stopped');
    return rec;
  }

  /** Records a use of a process; the idle timeout counts from the last one. */
  #touch(proc: PiProcess): void {
    const rec = this.#procs.get(proc);
    if (rec) rec.lastActive = this.#clock.now();
  }

  /** Running processes as idle-policy candidates. */
  #candidates(): Array<{ proc: PiProcess; lastActive: number; busy: boolean }> {
    const out: Array<{ proc: PiProcess; lastActive: number; busy: boolean }> = [];
    for (const [proc, rec] of this.#procs) {
      if (proc.phase !== 'ready' || proc.stopping) continue;
      out.push({ proc, lastActive: rec.lastActive, busy: proc.busy || proc.state?.isCompacting === true || proc.client.pending > 0 || rec.restartPending });
    }
    return out;
  }

  /**
   * The model a session runs on when it starts again: its own while it is still available (nullcode
   * offers the provider, the provider has a key and its list has the model), else the default model
   * from the settings (an old chat, a removed key). Never another model of the user's choosing.
   */
  #runnable(model: { provider: string; id: string } | null | undefined, level: ThinkingLevel): LaunchModel {
    if (model && providerById(model.provider) && this.#d.secrets.hasKey(model.provider) && this.#d.catalog.find(modelRef(model.provider, model.id))) {
      return { provider: model.provider, id: model.id, level };
    }
    return { ...parseModelRef(this.#d.settings.get().defaultModel), level };
  }

  /** How to start a process's session again: same file (or id when it has none yet), current model and effort. */
  #resumeSpec(proc: PiProcess, rec: ProcRecord): LaunchSpec {
    const state = proc.state;
    const model = this.#runnable(state?.model ?? rec.spec.model, state?.thinkingLevel ?? rec.spec.model.level);
    const session: LaunchSpec['session'] = state?.sessionFile && existsSync(state.sessionFile) ? { file: state.sessionFile } : state ? { id: state.sessionId } : rec.spec.session;
    return { ...rec.spec, model, session };
  }

  /**
   * Forgets a process that stops or stopped; with `park`, its session restarts on the next call.
   * @returns The process's resume spec, or null when the service did not start it.
   */
  #retire(proc: PiProcess, park: boolean): LaunchSpec | null {
    const rec = this.#procs.get(proc);
    if (!rec) return null;
    this.#procs.delete(proc);
    const spec = this.#resumeSpec(proc, rec);
    if (park && proc.state) this.#parked.set(proc.state.sessionId, spec);
    return spec;
  }

  async #ensure(sessionId: string): Promise<PiProcess> {
    await this.#reconfiguring;
    // Checked first: a restart holds the session while its old process is still stopping.
    const pending = this.#starting.get(sessionId);
    if (pending) return pending;
    const running = this.#used(sessionId);
    if (running) return running;
    const start = (async () => {
      const parked = this.#parked.get(sessionId);
      const saved = this.#d.index.get(sessionId) ?? (parked ? undefined : (await this.#d.index.refresh(), this.#d.index.get(sessionId)));
      if (!saved && !parked) throw new AppFailure('not-found', `session ${sessionId} not found`);
      const cwd = parked?.cwd ?? saved!.cwd;
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new AppFailure('not-found', `the folder of this session no longer exists: ${cwd}`, { cwd });
      if (parked) {
        // Launch flags (trust, codemode, extensions) follow the current settings, as on any restart.
        const session: LaunchSpec['session'] = saved ? { file: saved.file } : parked.session;
        return this.#spawn(this.#spec(parked.kind, parked.cwd, this.#runnable(parked.model, parked.model.level), session));
      }
      const settings = this.#d.settings.get();
      const model = this.#runnable(saved!.model, saved!.thinkingLevel ?? settings.defaultEffort);
      return this.#spawn(this.#spec(saved!.kind, saved!.cwd, model, { file: saved!.file }));
    })();
    this.emit('session.status', { sessionId, status: 'starting' });
    return this.#hold(sessionId, start);
  }

  /** `#restart` for callers that do not wait: a failure is logged. */
  #restartLogged(proc: PiProcess, synced = false): Promise<unknown> {
    return this.#restart(proc, {}, synced).catch((error: unknown) => console.error(`nullcode: restart failed: ${errorMessage(error)}`));
  }

  /**
   * Runs the restart a settings change left pending, once the process is no longer busy.
   * @returns Whether it restarts.
   */
  #restartIfPending(proc: PiProcess): boolean {
    if (proc.busy || !this.#procs.get(proc)?.restartPending) return false;
    void this.#restartLogged(proc);
    return true;
  }

  /**
   * Replaces a process with a fresh one for the same session, optionally on another model or in
   * another cwd (a worktree: only before the session has a file, whose header pi writes then).
   * Launch flags (trust, codemode, extensions) follow the current settings.
   * @param synced pi's settings.json was just written.
   */
  async #restart(proc: PiProcess, change: { model?: LaunchModel; cwd?: string }, synced = false): Promise<PiProcess> {
    const previousId = proc.sessionId;
    const run = (async () => {
      // Parked first: if the new process fails to start, the next call on the session starts it again.
      const resume = this.#retire(proc, true);
      if (!resume) throw new AppFailure('pi-exited', 'the pi process of this session has stopped');
      const spec = this.#spec(resume.kind, change.cwd ?? resume.cwd, change.model ?? resume.model, resume.session);
      if (change.cwd && previousId) this.#parked.set(previousId, spec);
      await this.#d.host.stop(proc);
      return this.#spawn(spec, synced);
    })();
    const next = previousId ? await this.#hold(previousId, run) : await run;
    if (previousId && next.sessionId && next.sessionId !== previousId) this.emit('session.replaced', { previousId, sessionId: next.sessionId, reason: 'restart' });
    return next;
  }

  /** Queues `restartAll` after a change that pi reads only at startup (keys, Agent settings, trust, models.json). */
  #reconfigure(): void {
    this.#reconfiguring = this.#reconfiguring.then(() => this.restartAll()).catch((error: unknown) => console.error(`nullcode: restart after a settings change failed: ${errorMessage(error)}`));
  }

  /** Re-reads the process's session file in the index (the whole dir when pi has not named one). */
  #refreshIndex(proc: PiProcess): Promise<boolean> {
    const file = proc.state?.sessionFile;
    return this.#d.index.refresh(file ? [file] : undefined);
  }

  /** Pushes fresh session stats (context meter) to the renderer. */
  async #pushStats(proc: PiProcess): Promise<void> {
    const result = await proc.request('get_session_stats', {});
    if (result.ok && proc.sessionId) this.emit('session.stats', { sessionId: proc.sessionId, stats: result.value });
  }

  #onStatus(proc: PiProcess): void {
    const sessionId = proc.sessionId;
    if (!sessionId) return;
    const status: SessionRunStatus = proc.phase === 'exited' ? 'stopped' : proc.phase === 'starting' ? 'starting' : proc.streaming ? 'streaming' : 'idle';
    this.emit('session.status', { sessionId, status });
  }

  #onEvent(proc: PiProcess, event: PiEvent): void {
    this.#touch(proc);
    const sessionId = proc.sessionId;
    if (sessionId) this.emit('pi.event', { sessionId, event });
    switch (event.type) {
      case 'agent_settled':
        void this.#refreshIndex(proc);
        if (this.#restartIfPending(proc)) break;
        void proc.refreshState();
        void this.#pushStats(proc);
        this.armIdle();
        break;
      case 'compaction_end':
        void this.#pushStats(proc);
        break;
      case 'subagent':
        // The last running subagent of an idle session ended: a pending restart or the idle timer can go on.
        if (!proc.busy && !this.#restartIfPending(proc)) this.armIdle();
        break;
      case 'session_info_changed':
        void this.#refreshIndex(proc);
        break;
      default:
        // Other events are only forwarded.
        break;
    }
  }
}

/**
 * Unwraps a pi result inside the main process; failures become `AppFailure` and reach the
 * renderer as a typed `Result` at the IPC edge.
 */
export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new AppFailure(result.error.code, result.error.message, result.error.detail);
  return result.value;
}
