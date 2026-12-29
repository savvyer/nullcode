/**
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
 * the same at startup for worktrees no session holds (`unusedWorktrees`). A subagent's worktree
 * (pi-package/extensions/subagents.ts) belongs to its top-level session and goes with it.
 *
 * Sandboxed sessions (src/main/sandbox/) differ in their place: the first prompt may move a session
 * into its project's sandbox the same way, to another sessions folder, and its pi then runs in the
 * project's container. Records here (`LaunchSpec`, cwds) always name the host's paths.
 *
 * While a session's process starts, restarts or moves, `#starting` holds the start: calls on the
 * session wait for it rather than reach a process that is stopping.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { sessionDataDir } from '../session-paths.ts';
import { type DataPaths, inNoFolderDirs, isNoFolder, type NoFolderPaths } from '../paths.ts';
import { modelRef, parseModelRef, type EventMap, type GitBashStatus, type ModelChoice, type OpenedSession, type PromptAttachment, type SessionRunStatus, type SessionSummary, type WorktreeLoss } from '../../shared/api.ts';
import { Emitter } from '../../shared/emitter.ts';
import { AppFailure, errorMessage, type AppError, type Result } from '../../shared/errors.ts';
import { planFork } from '../../shared/fork.ts';
import type { ImageContent, PiEvent, PiSessionStats, PiSlashCommand, PiState, QueueMode, SessionEntry, ThinkingLevel } from '../../shared/pi-types.ts';
import type { ModelCatalog } from '../catalog/catalog.ts';
import { connectedModel } from '../catalog/connected.ts';
import { supportedLevels } from '../catalog/map.ts';
import { FILE_LIMITS, type FileService } from '../files.ts';
import { isRecord, readJson, writeFileAtomic, isPathInside, pathKey, samePath } from '../fs-util.ts';
import { PiHost, type PiProcess } from '../pi/host.ts';
import type { CommandLister } from '../pi/commands.ts';
import { buildPiArgs, buildPiEnv, type HostEnv, type LaunchModel, type LaunchSpec } from '../pi/launch.ts';
import { projectFiles } from '../project-files.ts';
import { guestPath, hostPath } from '../sandbox/guest-path.ts';
import type { Place, Places, Sandbox } from '../sandbox/places.ts';
import type { SandboxLaunch, SandboxService } from '../sandbox/service.ts';
import type { SecretStore } from '../secrets.ts';
import type { McpStore } from '../mcp.ts';
import { piSettingsPatch, writePiSettings, type AppSettingsStore } from '../settings.ts';
import { canWorktree } from '../../shared/worktrees.ts';
import { gitInfo, newWorktreeName, unusedWorktrees, type WorktreeRef } from '../worktrees.ts';
import type { McpLaunchServer } from '../../shared/mcp.ts';
import { idleExpired, idleTimeoutMs, nextIdleCheck } from './idle.ts';
import { readEntries } from './parse.ts';
import type { SessionIndex } from './session-index.ts';
import { UnsentStore, type UnsavedSession } from './unsent.ts';

export interface SessionServiceDeps {
  host: PiHost;
  index: SessionIndex;
  /** App and Agent settings; their `changed` events drive settings sync, restarts and the idle timer. */
  settings: AppSettingsStore;
  files: FileService;
  /** Keys for pi's environment and whether one exists; `changed` restarts pi processes. */
  secrets: Pick<SecretStore, 'envKeys' | 'hasKey' | 'on'>;
  /** MCP servers of Settings → MCP for pi's environment; `changed` restarts pi processes. */
  mcp: Pick<McpStore, 'launchServers' | 'on'>;
  /** Model lookup for validation; `modelsJsonChanged` restarts pi processes. */
  catalog: Pick<ModelCatalog, 'find' | 'on' | 'state'>;
  gitBash: () => GitBashStatus;
  /** Commands of a folder without a session (src/main/pi/commands.ts). */
  listCommands: CommandLister;
  /** Data paths in realpath form (backend.ts), as pi reports cwds and session files. */
  paths: NoFolderPaths & Pick<DataPaths, 'branchesFile' | 'unsentFile'>;
  places: Places;
  /** Containers of sandboxed sessions, and the token their `gh` and git get when the user allows it. */
  sandbox: Pick<SandboxService, 'prepare' | 'reset' | 'githubToken'>;
  resources: { piEntry: string; piPackage: string; binDir: string | null };
  /** Elements picked in the built-in browser, for `element` attachments (src/main/browser/service.ts). */
  elements?: { takeElement(token: string): { block: string; image: ImageContent | null; taken?: () => void } };
  baseEnv: HostEnv;
  platform: NodeJS.Platform;
  /** Time source and timer of the idle policy (tests pass a fake clock). */
  clock?: Clock;
}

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

/** A session without a file has its name only in its process, so a new one is told it. */
interface SessionSpec extends LaunchSpec { name?: string | undefined }

interface ProcRecord {
  /** How the process was launched (the base of its restart). */
  spec: LaunchSpec;
  /** Clock time of the last use (idle policy). */
  lastActive: number;
  /** Restart once the running turn settles (settings changed while streaming). */
  restartPending: boolean;
  /** Being moved into a sandbox or worktree, which may take minutes (an image is built): it must be there at the end. */
  moving?: boolean;
  /** Prompts being built and sent: the process must stay until pi has them. */
  prompting: number;
}

/** The spec with the paths pi gets. */
function named(spec: LaunchSpec, toPi: (file: string) => string): LaunchSpec {
  return {
    ...spec,
    cwd: toPi(spec.cwd),
    sessionDir: toPi(spec.sessionDir),
    session: spec.session && 'file' in spec.session ? { file: toPi(spec.session.file) } : spec.session,
    ...(spec.worktree ? { worktree: { ...spec.worktree, root: toPi(spec.worktree.root), project: toPi(spec.worktree.project) } } : {}),
  };
}

/**
 * Throws `busy` while a turn or a compaction runs or a subagent works: commands that replace the
 * session (which ends its subagents) or touch its files need an idle agent.
 */
export function requireIdle(proc: PiProcess, what: string): void {
  if (proc.busy) throw new AppFailure('busy', `stop the agent${proc.streaming ? '' : '\'s subagents'} before ${what}`);
  if (proc.compacting) throw new AppFailure('busy', `wait for the compaction to end before ${what}`);
}

export class SessionService extends Emitter<EventMap> {
  readonly #d: SessionServiceDeps;
  readonly #clock: Clock;
  readonly #procs = new Map<PiProcess, ProcRecord>();
  /** Session starts in progress, so concurrent opens share one process. */
  #starting = new Map<string, Promise<PiProcess>>();
  /** How to start sessions whose process was stopped while idle or crashed, by session id. */
  #parked = new Map<string, SessionSpec>();
  #cancelIdleTimer: (() => void) | null = null;
  /**
   * Parent of branches that have no file yet (a fork at the first user message), for the sidebar tree.
   * Kept when the file does not name it: pi takes a parent only with `new_session`, not at a restart.
   */
  #forkParents = new Map<string, string>();
  /** What the branches file holds. */
  #savedBranches = '{}';
  readonly #unsent: UnsentStore;
  #sweeping: Promise<void> | null = null;
  /** Restarts after a settings, key or model list change; session calls wait for it. */
  #reconfiguring: Promise<void> = Promise.resolve();
  /** Counts those changes: a process that was starting meanwhile may have read the old values. */
  #configuration = 0;

  constructor(deps: SessionServiceDeps) {
    super();
    this.#d = deps;
    this.#clock = deps.clock ?? realClock;
    this.#unsent = new UnsentStore(deps.paths.unsentFile);
    deps.host.on('event', ({ process, event }) => this.#onEvent(process, event));
    deps.host.on('status', ({ process }) => {
      // An expected exit (close, idle stop, restart, quit) ends the record; a crash parks it below.
      if (process.phase === 'exited' && process.stopping) this.#procs.delete(process);
      this.#onStatus(process);
    });
    deps.host.on('state', ({ process }) => {
      if (!process.state) return;
      this.#keepUnsaved(process.state.sessionId);
      this.emit('session.state', { sessionId: process.state.sessionId, state: process.state });
    });
    deps.host.on('crashed', ({ process, code, signal, stderr, working }) => {
      const sessionId = process.sessionId;
      this.#retire(process, true);
      if (sessionId) this.emit('pi.crashed', { sessionId, code, signal, stderr: stderr.slice(-4000), working });
    });
    deps.host.on('drained', ({ process }) => this.#restartIfPending(process));
    deps.index.on('changed', () => {
      for (const id of this.#forkParents.keys()) if (deps.index.get(id)?.parentFile) this.#forkParents.delete(id);
      void this.#saveBranches().catch((error: unknown) => console.error(`nullcode: branches not saved: ${errorMessage(error)}`));
      this.emit('sessions.changed', {});
    });
    deps.settings.on('changed', ({ parts }) => {
      // Trust and Agent values are launch flags or settings pi reads at startup; the default model
      // only matters for pi's own new sessions, so running sessions keep their --model.
      if (parts.includes('agent') || parts.includes('trust')) this.#reconfigure();
      else if (parts.includes('defaultModel')) void this.syncPiSettings().catch((error: unknown) => console.error(`nullcode: pi settings sync failed: ${errorMessage(error)}`));
      if (parts.includes('idleStopMinutes')) this.armIdle();
    });
    deps.secrets.on('changed', () => this.#reconfigure());
    deps.mcp.on('changed', () => this.#reconfigure());
    deps.catalog.on('modelsJsonChanged', () => this.#reconfigure());
  }

  processOf(sessionId: string): PiProcess | undefined {
    return this.#d.host.processes.find((p) => p.sessionId === sessionId && p.phase === 'ready');
  }

  /** `processOf` that also counts as a use of the process (idle policy). */
  #used(sessionId: string): PiProcess | undefined {
    const proc = this.processOf(sessionId);
    if (proc) this.#touch(proc);
    return proc;
  }

  status(sessionId: string): SessionRunStatus {
    return this.#statusOf(sessionId, this.processOf(sessionId));
  }

  #statusOf(sessionId: string, proc: PiProcess | undefined): SessionRunStatus {
    if (this.#starting.has(sessionId)) return 'starting';
    if (!proc) return 'stopped';
    return workStatus(proc);
  }

  /** Sessions on disk plus running sessions that have no file yet. */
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
      sandbox: s.sandbox,
      kind: s.kind,
      parentId: s.parentId ?? this.#forkParents.get(s.id) ?? null,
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
      out.unshift({ id, title: name ?? '', name, firstMessage: null, cwd: spec.cwd, project: spec.worktree?.project ?? spec.cwd, worktree: spec.worktree ? { root: spec.worktree.root, branch: spec.worktree.branch } : null, sandbox: this.#d.places.of(spec.sessionDir).sandbox !== null, kind: isNoFolder(this.#d.paths, spec.cwd) ? 'nofolder' : 'project', parentId: this.#forkParents.get(id) ?? null, createdAt: now, modifiedAt: now, messageCount: 0, model, thinkingLevel, persisted: false, status: this.#statusOf(id, running.get(id)) });
    };
    for (const [proc, rec] of this.#procs) {
      const state = proc.state;
      if (!state || listed.has(state.sessionId)) continue;
      unsaved(state.sessionId, state.sessionName ?? null, rec.spec, state.model ? { provider: state.model.provider, id: state.model.id } : null, state.thinkingLevel);
    }
    for (const [id, spec] of this.#parked) {
      if (!listed.has(id)) unsaved(id, spec.name ?? null, spec, { provider: spec.model.provider, id: spec.model.id }, spec.model.level);
    }
    return out;
  }

  async open(sessionId: string): Promise<OpenedSession> {
    const proc = await this.#ensure(sessionId);
    return this.#opened(proc);
  }

  /** The session has no file until its first message. */
  async create(projectPath: string, model: ModelChoice = {}): Promise<OpenedSession> {
    const cwd = await this.#projectDir(projectPath);
    const proc = await this.#spawn(this.#spec(cwd, this.#model(model), null, this.#d.places.host));
    return this.#opened(proc);
  }

  /** Starts a session without a project folder, in a new empty folder of its own under userData. */
  async createNoFolder(model: ModelChoice = {}): Promise<OpenedSession> {
    const cwd = path.join(this.#d.paths.noFolderDir, randomUUID());
    await mkdir(cwd, { recursive: true });
    const proc = await this.#spawn(this.#spec(cwd, this.#model(model), null, this.#d.places.host));
    return this.#opened(proc);
  }

  async close(sessionId: string): Promise<void> {
    this.#parked.delete(sessionId);
    this.#unsent.set(sessionId, null);
    const proc = this.processOf(sessionId);
    if (proc) await this.#d.host.stop(proc);
  }

  async rename(sessionId: string, name: string): Promise<void> {
    const proc = await this.#ensure(sessionId);
    unwrap(await proc.request('set_session_name', { name }));
    await this.#refreshIndex(proc);
  }

  /**
   * Deletes sessions for good: stops their pi processes (a running turn too), removes their
   * transcripts and data folders (src/shared/session-data.ts) and, for sessions without a project
   * folder, their own folder. Unknown ids are skipped.
   */
  async delete(sessionIds: readonly string[]): Promise<void> {
    // A restart in progress would start the sessions again after they were stopped here.
    await this.#reconfiguring;
    const results = await Promise.all(sessionIds.map((sessionId) => this.#deleteOne(sessionId)));
    const files = results.flatMap((r) => (r.file ? [r.file] : []));
    // An unsaved session has no file, so no index change announces that it is gone.
    const changed = await this.#d.index.refresh(files.length ? files : undefined);
    for (const id of sessionIds) this.#unsent.set(id, null);
    const gone = new Set(sessionIds);
    const remaining = this.list().filter((s) => !gone.has(s.id));
    // Such a folder goes with its last session: branches share it.
    const inUse = new Set(remaining.map((s) => pathKey(s.cwd)));
    const ownDirs = new Set(results.flatMap((r) => (r.ownDir && !inUse.has(pathKey(r.ownDir)) ? [r.ownDir] : [])));
    await Promise.all([...ownDirs].map((dir) => rm(dir, { recursive: true, force: true })));
    // So do the worktrees they held: their own, shared by their branches, and their subagents'.
    const held = this.#d.places.allWorktrees().filter((ref) => results.some((r) => r.worktree && samePath(r.worktree, ref.root)) || (ref.owner !== null && gone.has(ref.owner)));
    await this.#removeWorktrees(unusedWorktrees(held, remaining));
    if (!changed) this.emit('sessions.changed', {});
  }

  /** What `delete` would destroy in the worktrees only these sessions hold. */
  async worktreeLoss(sessionIds: readonly string[]): Promise<WorktreeLoss> {
    const all = this.#d.places.allWorktrees();
    const sessions = this.list();
    const left = new Set(unusedWorktrees(all, sessions));
    const going = unusedWorktrees(all, sessions.filter((s) => !sessionIds.includes(s.id))).filter((ref) => !left.has(ref));
    const losses = await Promise.all(going.map((ref) => this.#d.places.worktreeLoss(ref, going)));
    return { files: losses.some((l) => l.files), commits: losses.some((l) => l.commits), unknown: losses.some((l) => l.unknown) };
  }

  /**
   * Removes the worktrees no session holds (left by a crash or by an older version, which kept
   * worktrees with changes), as deleting their last session would have. Runs at startup, after the
   * index has loaded; they are chosen before this returns, so bridge calls (a session moving into a
   * new worktree) may run while they are removed.
   */
  sweepWorktrees(): Promise<void> {
    return this.#removeWorktrees(unusedWorktrees(this.#d.places.allWorktrees(), this.list()));
  }

  /** Removes worktrees one after another: they may share a repository, whose lock git takes. */
  async #removeWorktrees(refs: readonly WorktreeRef[]): Promise<void> {
    for (const ref of refs) await this.#d.places.removeWorktree(ref);
  }

  /** Stops one session and removes its file; returns the file, its own folder if it has no project folder, and the root of the worktree it ran in. */
  async #deleteOne(sessionId: string): Promise<{ file: string | null; ownDir: string | null; worktree: string | null }> {
    await this.#starting.get(sessionId)?.catch(() => {});
    const proc = this.processOf(sessionId);
    const spec = this.#specOf(sessionId);
    const saved = this.#d.index.get(sessionId);
    const file = proc?.state?.sessionFile ?? saved?.file;
    const sessionsDir = this.sessionsDirOf(sessionId);
    this.#parked.delete(sessionId);
    this.#forkParents.delete(sessionId);
    for (const [child, parent] of this.#forkParents) if (parent === sessionId) this.#forkParents.delete(child);
    if (proc) {
      this.#procs.delete(proc);
      await this.#d.host.stop(proc);
    }
    const cwd = saved?.cwd ?? spec?.cwd;
    // A container writes its transcripts: their cwd counts only within its own place.
    const { sandbox, worktrees } = this.#d.places.of(sessionsDir);
    const ownDir = cwd && isNoFolder(this.#d.paths, cwd) && (!sandbox || samePath(sandbox.project, this.#d.paths.noFolderDir)) ? cwd : null;
    const worktree = cwd ? (worktrees.of(cwd)?.root ?? null) : null;
    // Tasks, subagents and checkpoints.
    await rm(sessionDataDir(sessionsDir, sessionId), { recursive: true, force: true });
    // Directly in it: a container names the file, and a folder in between may be its link to elsewhere.
    if (!file || !samePath(path.dirname(file), sessionsDir)) return { file: null, ownDir, worktree };
    await rm(file, { force: true });
    return { file, ownDir, worktree };
  }

  /** Entries of a session (all branches) and the active leaf. */
  async entries(sessionId: string, since?: string): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
    const proc = await this.#ensure(sessionId);
    return unwrap(await proc.request('get_entries', since ? { since } : {}));
  }

  /**
   * "Branch from here" (src/shared/fork.ts). The process switches to the new session.
   * @returns The new session, the mode used and the composer prefill (fork at a user message).
   */
  async fork(sessionId: string, entryId: string): Promise<OpenedSession & { mode: 'fork' | 'clone'; prefill: string | null; parentId: string }> {
    const proc = await this.#ensure(sessionId);
    requireIdle(proc, 'branching');
    const before = proc.state;
    const level = this.#effort(proc, this.#record(proc));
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
    // No event announces the switch: read the new session id.
    let next = unwrap(await proc.refreshState());
    // pi starts a branch on the model and effort of the process's start, not on those picked since.
    if (before?.model && (next.model?.provider !== before.model.provider || next.model.id !== before.model.id || next.thinkingLevel !== before.thinkingLevel)) {
      const switched = await this.#switchModel(proc, { provider: before.model.provider, id: before.model.id, level });
      if (switched.ok) next = switched.value;
    }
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
   * Sends a prompt (or a slash command) with attachments; while a turn runs, pi queues it and hands it to the model after the current step.
   * @returns pi's disposition; `no-api-key` when no key is configured.
   */
  async prompt(sessionId: string, text: string, attachments: PromptAttachment[], move: { worktree?: boolean; sandbox?: boolean } = {}): Promise<{ disposition: 'started' | 'queued' | 'handled' }> {
    const proc = await this.#maybeMove(await this.#ensure(sessionId), text, move);
    const rec = this.#record(proc);
    if (this.#d.platform === 'win32' && !proc.options.container && !this.#d.settings.agent().shellPath) {
      const bash = this.#d.gitBash();
      if (bash.status === 'missing') throw new AppFailure('git-bash-missing', 'Git Bash is required on Windows', { installUrl: bash.installUrl });
    }
    rec.prompting++;
    try {
      const { message, images, taken } = await this.#d.files.buildPrompt(text, attachments, {
        cwd: rec.spec.cwd,
        shownPath: (file) => proc.toPi(file),
        transcript: async (id) => {
          const s = this.#d.index.get(id);
          const body = await this.#d.index.transcript(id, FILE_LIMITS.chatChars);
          return s && body !== null ? { title: s.name ?? s.firstMessage ?? '', text: body } : null;
        },
        ...(this.#d.elements ? { element: (token: string) => this.#d.elements!.takeElement(token) } : {}),
      });
      const sent = unwrap(await proc.prompt(message, images));
      // Only now: a prompt that failed is sent again with the same attachments, and so is a queued one that is edited.
      if (sent.disposition !== 'queued') taken();
      return sent;
    } finally {
      rec.prompting--;
      this.#restartIfPending(proc);
    }
  }

  async setQueueMode(sessionId: string, text: string, mode: QueueMode): Promise<void> {
    const proc = this.#used(sessionId);
    if (proc) unwrap(await proc.setQueueMode(text, mode));
  }

  /** `removed` is false when the message was no longer queued: the model got it. */
  async dequeue(sessionId: string, text: string, mode: QueueMode): Promise<{ removed: boolean; error: AppError | null }> {
    const proc = this.#used(sessionId);
    return proc ? unwrap(await proc.dequeue(text, mode)) : { removed: false, error: null };
  }

  async abort(sessionId: string): Promise<void> {
    const proc = this.#used(sessionId);
    if (!proc) return;
    unwrap(await proc.abort());
  }

  async compact(sessionId: string, instructions?: string): Promise<void> {
    const proc = await this.#ensure(sessionId);
    // The result of background work would start a turn on the history that is being replaced. Not when a turn
    // runs: a result already in pi's queue would be sent twice.
    const hold = !proc.streaming;
    const rec = this.#record(proc);
    // Until the messages queued meanwhile are sent.
    rec.prompting++;
    try {
      unwrap(await proc.stopForCompaction());
      if (hold) await proc.backgroundResults('hold');
      unwrap(await proc.request('compact', instructions ? { customInstructions: instructions } : {}));
    } finally {
      if (!(await proc.sendAfterCompaction()) && hold) await proc.backgroundResults('wake');
      rec.prompting--;
      this.#restartIfPending(proc);
    }
  }

  /**
   * Switches the model. With a key for its provider pi switches live (`set_model`); without one pi
   * refuses (`Model not found`), so the process restarts with the new `--model`, which works keyless.
   */
  async setModel(sessionId: string, ref: string): Promise<PiState> {
    const info = this.#d.catalog.find(ref);
    if (!info) throw new AppFailure('not-found', `unknown model ${ref}`);
    const proc = await this.#ensure(sessionId);
    const rec = this.#record(proc);
    const level = this.#effort(proc, rec);
    if (this.#d.secrets.hasKey(info.provider)) {
      const result = await this.#switchModel(proc, { provider: info.provider, id: info.id, level });
      if (result.ok) return result.value;
      if (result.error.code !== 'model-not-found') throw new AppFailure(result.error.code, result.error.message);
    }
    requireIdle(proc, 'switching models');
    if (proc.held) throw new AppFailure('busy', 'stop the background tasks before switching to this model: it needs a restart of the agent');
    const next = await this.#restart(proc, { model: { provider: info.provider, id: info.id, level } });
    return next.state!;
  }

  /** pi clamps the level to the model. */
  async setEffort(sessionId: string, level: ThinkingLevel): Promise<PiState> {
    const proc = await this.#ensure(sessionId);
    const { spec } = this.#record(proc);
    // Before pi answers: a model switch under way must not put the old one back.
    spec.model = { ...spec.model, level };
    unwrap(await proc.request('set_thinking_level', { level }));
    return unwrap(await proc.refreshState());
  }

  async #switchModel(proc: PiProcess, model: LaunchModel): Promise<Result<PiState>> {
    const { spec } = this.#record(proc);
    const asked = spec.model.level;
    const result = await proc.request('set_model', { provider: model.provider, modelId: model.id });
    if (!result.ok) return result;
    // An effort picked meanwhile is newer than the one to keep.
    const level = spec.model.level === asked ? model.level : spec.model.level;
    spec.model = { ...model, level };
    // pi keeps its own level, which a model without levels had put at off.
    unwrap(await proc.request('set_thinking_level', { level }));
    return proc.refreshState();
  }

  /**
   * The effort of a session for another model or a restart. pi clamps a level the model lacks (to off
   * without thinking), which nobody chose: the one asked for counts, so that a model that has it
   * (another one, or llama.cpp's once it is loaded) gets it.
   */
  #effort(proc: PiProcess, { spec }: ProcRecord): ThinkingLevel {
    const { state } = proc;
    const { level } = spec.model;
    // An extension may have set another one the model has.
    return state?.model && supportedLevels(state.model).includes(level) ? state.thinkingLevel : level;
  }

  async state(sessionId: string): Promise<PiState> {
    const proc = await this.#ensure(sessionId);
    return unwrap(await proc.refreshState());
  }

  async stats(sessionId: string): Promise<PiSessionStats> {
    return unwrap(await (await this.#ensure(sessionId)).request('get_session_stats', {}));
  }

  async commands(sessionId: string): Promise<PiSlashCommand[]> {
    const proc = await this.#ensure(sessionId);
    const { commands } = unwrap(await proc.request('get_commands', {}));
    return this.#offered(commands, this.#record(proc).spec.cwd);
  }

  /** For reading a session that cannot start. */
  async saved(sessionId: string): Promise<{ entries: SessionEntry[]; leafId: string | null }> {
    const session = this.#d.index.get(sessionId);
    if (!session) throw new AppFailure('not-found', `session ${sessionId} not found`);
    const { entries } = await readEntries(session.file, 0);
    return { entries, leafId: entries.at(-1)?.id ?? null };
  }

  /** What `commands` will give for a new session in the folder, or without one. */
  async commandsIn(projectPath: string | null): Promise<PiSlashCommand[]> {
    // Before pi starts: its settings.json decides whether skills are commands.
    await this.syncPiSettings();
    const cwd = projectPath === null ? this.#d.places.host.agentDir : await this.#projectDir(projectPath);
    return this.#offered(await this.#d.listCommands(cwd, projectPath === null ? 'none' : this.#trust(cwd)), cwd);
  }

  #offered(commands: PiSlashCommand[], cwd: string): PiSlashCommand[] {
    // pi's `/llama` works only in its terminal UI; a prompt of the user's by that name stays.
    const files = projectFiles(cwd, this.#d.places.host.agentDir);
    return commands.filter((c) => !INTERNAL_COMMAND.test(c.name) && !(c.name === 'llama' && c.source === 'extension')
      && !(c.source === 'skill' && c.sourceInfo?.path && !files.skill(hostPath(c.sourceInfo.path))));
  }

  respondUi(sessionId: string, response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): void {
    const proc = this.#used(sessionId);
    if (!proc) throw new AppFailure('not-found', `session ${sessionId} is not running`);
    proc.respondUi(response);
  }

  /** True when pi's settings.json changed. */
  async syncPiSettings(place: Place = this.#d.places.host): Promise<boolean> {
    const bash = this.#d.platform === 'win32' && !place.sandbox ? this.#d.gitBash() : { status: 'not-needed' as const };
    const detected = bash.status === 'found' ? bash.path : null;
    const agent = this.#d.settings.agent();
    // The shell setting names a program of the host.
    return writePiSettings(path.join(place.agentDir, 'settings.json'), piSettingsPatch(this.#d.settings.get(), place.sandbox ? { ...agent, shellPath: '' } : agent, detected));
  }

  /**
   * Restarts every process so it re-reads settings.json, models.json and keys: idle ones now,
   * streaming ones when they settle. pi's settings.json is written once for all of them.
   */
  async restartAll(): Promise<void> {
    await this.syncPiSettings();
    await Promise.all(
      [...this.#procs].map(async ([proc, rec]) => {
        if (proc.phase !== 'ready' || proc.stopping) return;
        if (this.#inUse(proc, rec)) rec.restartPending = true;
        else await this.#restartLogged(proc, true);
      }),
    );
  }

  async shutdown(): Promise<void> {
    for (const rec of this.#procs.values()) rec.restartPending = false;
    this.#cancelIdleTimer?.();
    this.#cancelIdleTimer = null;
    await this.#d.host.stopAll();
    await this.#unsent.written();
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

  /** Reads the parents pi's files do not name: pi takes none when it starts again a branch that was never saved. */
  async loadBranches(): Promise<void> {
    const saved = await readJson(this.#d.paths.branchesFile);
    if (!isRecord(saved)) return;
    for (const [id, parent] of Object.entries(saved)) if (typeof parent === 'string') this.#forkParents.set(id, parent);
    this.#savedBranches = JSON.stringify(saved);
  }

  /** Reads what was not sent before the app ended, and offers its sessions again that have no file: they would be gone with it. */
  async loadUnsent(): Promise<void> {
    await this.#unsent.load();
    for (const [id, { session }] of this.#unsent.entries) {
      if (id === '' || this.#d.index.get(id)) continue;
      if (!session) {
        this.#unsent.set(id, null);
        continue;
      }
      this.#parked.set(id, this.#spec(session.cwd, session.model, { id }, this.#d.places.of(session.sessionDir), session.name ?? undefined));
      if (session.parent) this.#forkParents.set(id, session.parent);
    }
  }

  unsent(): Record<string, Record<string, unknown>> {
    return Object.fromEntries([...this.#unsent.entries].map(([id, { content }]) => [id, content]));
  }

  /** @param sessionId null for the empty chat. */
  setUnsent(sessionId: string | null, content: Record<string, unknown> | null): void {
    if (sessionId === null || !content || this.#d.index.get(sessionId)) {
      this.#unsent.set(sessionId ?? '', content && { content, session: null });
      return;
    }
    const session = this.#unsavedSession(sessionId);
    // Deleted meanwhile.
    if (session) this.#unsent.set(sessionId, { content, session });
  }

  /** What was not sent in a session without a file is kept with what starts it again: its model, effort or name changed. */
  #keepUnsaved(sessionId: string): void {
    const kept = this.#unsent.entries.get(sessionId);
    if (kept?.session) this.setUnsent(sessionId, kept.content);
  }

  #unsavedSession(sessionId: string): UnsavedSession | null {
    const running = [...this.#procs].find(([proc]) => proc.sessionId === sessionId);
    const spec = running ? this.#resumeSpec(...running) : this.#parked.get(sessionId);
    return spec ? { cwd: spec.cwd, sessionDir: spec.sessionDir, model: spec.model, name: spec.name ?? null, parent: this.#forkParents.get(sessionId) ?? null } : null;
  }

  /** Only branches with a file: `loadUnsent` knows the others that are kept. */
  async #saveBranches(): Promise<void> {
    const text = JSON.stringify(Object.fromEntries([...this.#forkParents].filter(([id]) => this.#d.index.get(id))));
    if (text === this.#savedBranches) return;
    await writeFileAtomic(this.#d.paths.branchesFile, `${text}\n`);
    this.#savedBranches = text;
  }

  async ensure(sessionId: string): Promise<PiProcess> {
    return this.#ensure(sessionId);
  }

  /**
   * Before the first prompt of a session: moves it into its project's sandbox and into a worktree
   * of its own, each when asked to. Held as the session's start, so a prompt sent meanwhile waits
   * for the decision instead of making another worktree. A failure fails the prompt.
   * @param requested The composer's toggles.
   * @returns The process the prompt goes to.
   */
  #maybeMove(proc: PiProcess, text: string, requested: { worktree?: boolean; sandbox?: boolean }): Promise<PiProcess> {
    const rec = this.#record(proc);
    const { spec } = rec;
    const state = proc.state;
    const here = this.#d.places.of(spec.sessionDir);
    // userData may lie inside a git repository (`NULLCODE_USER_DATA` in development).
    const noFolder = isNoFolder(this.#d.paths, spec.cwd);
    const toWorktree = requested.worktree && !noFolder && !spec.worktree;
    const toSandbox = requested.sandbox && !here.sandbox;
    if (!state || proc.streaming) return Promise.resolve(proc);
    // Another prompt's decision or a restart in flight: decide again on the process it yields
    // (after a move that is a no-op).
    const pending = this.#starting.get(state.sessionId);
    if (pending) return pending.then((next) => this.#maybeMove(next, text, requested));
    if ((!toWorktree && !toSandbox) || this.#d.index.get(state.sessionId) || (state.sessionFile && existsSync(state.sessionFile))) return Promise.resolve(proc);
    rec.moving = true;
    return this.#hold(state.sessionId, (async () => {
      // A host worktree (its first prompt failed) is not in the container: the session gets another one there.
      const left = toSandbox ? this.#d.places.worktreeOf(spec.cwd) : null;
      const from = left?.project ?? spec.cwd;
      const place = toSandbox ? await this.#d.places.sandboxOf(noFolder ? this.#d.paths.noFolderDir : from) : here;
      // First, so that without Docker the session stays where it is.
      const launch = toSandbox ? await this.#d.sandbox.prepare(place) : undefined;
      if (toSandbox) await this.#d.index.watch();
      const git = toWorktree || left ? await gitInfo(from) : null;
      let cwd = from;
      // A container that got only the project folder of a larger repository has no git data for a worktree.
      const seen = place.sandbox?.folders;
      if (git && canWorktree(git) && (!seen || seen.some((folder) => isPathInside(folder, git.root)))) {
        try {
          cwd = await place.worktrees.add(from, git.root, newWorktreeName(text), git.defaultBranch);
        } catch (error) {
          throw new AppFailure('worktree-failed', `git could not create the worktree: ${errorMessage(error)}`);
        }
      }
      if (cwd === spec.cwd && place === here && !rec.restartPending) return proc;
      const next = await this.#restart(proc, { cwd, place, launch });
      if (left) await this.#removeWorktrees(unusedWorktrees([left], this.list()));
      this.emit('sessions.changed', {});
      return next;
    })().finally(() => {
      rec.moving = false;
      // After a failure: otherwise the process was replaced.
      this.#restartIfPending(proc);
    }));
  }

  #specOf(sessionId: string): LaunchSpec | undefined {
    const proc = this.processOf(sessionId);
    return (proc && this.#procs.get(proc)?.spec) ?? this.#parked.get(sessionId);
  }

  /** The sessions folder a session's files are in (saved or not). */
  sessionsDirOf(sessionId: string): string {
    const file = this.#d.index.get(sessionId)?.file;
    return this.#specOf(sessionId)?.sessionDir ?? (file ? path.dirname(file) : this.#d.places.host.sessionsDir);
  }

  sandboxOf(sessionId: string): Sandbox | null {
    return this.#d.places.of(this.sessionsDirOf(sessionId)).sandbox;
  }

  /** Makes the sandbox of a session's project anew; the sessions in it start again on their next call. */
  async resetSandbox(sessionId: string): Promise<void> {
    const sandbox = this.sandboxOf(sessionId);
    if (!sandbox) throw new AppFailure('not-found', 'the session has no sandbox');
    await this.#reconfiguring;
    const inside = [...this.#procs].filter(([, rec]) => this.#d.places.of(rec.spec.sessionDir).sandbox === sandbox).map(([proc]) => proc);
    const starting = [...this.#starting.keys()].some((id) => this.sandboxOf(id) === sandbox);
    if (starting || inside.some((proc) => proc.held || proc.compacting)) throw new AppFailure('busy', 'stop the agents and their background tasks in this sandbox before resetting it');
    await Promise.all(inside.map((proc) => {
      this.#retire(proc, true);
      return this.#d.host.stop(proc);
    }));
    await this.#d.sandbox.reset(sandbox);
  }

  /** Holds a start of a session in `#starting` until it settles; calls on the session wait for it. */
  async #hold(sessionId: string, start: Promise<PiProcess>): Promise<PiProcess> {
    this.#starting.set(sessionId, start);
    const release = () => { if (this.#starting.get(sessionId) === start) this.#starting.delete(sessionId); };
    try {
      const proc = await start;
      release();
      return proc;
    } catch (error) {
      release();
      // No process announces the end of a start that failed.
      this.emit('session.status', { sessionId, status: this.status(sessionId) });
      throw error;
    }
  }

  async #opened(proc: PiProcess): Promise<OpenedSession> {
    const [stateResult, entriesResult] = await Promise.all([proc.refreshState(), proc.request('get_entries', {})]);
    const state = unwrap(stateResult);
    const { entries, leafId } = unwrap(entriesResult);
    return { sessionId: state.sessionId, state, entries, leafId, queued: proc.queued, prompting: (this.#procs.get(proc)?.prompting ?? 0) > 0 };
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
    if (inNoFolderDirs(this.#d.paths, resolved)) throw new AppFailure('invalid-argument', 'folders of sessions without a project folder are not projects');
    return resolved;
  }

  #trust(cwd: string, project = cwd): LaunchSpec['trust'] {
    if (!existsSync(path.join(cwd, '.pi'))) return 'none';
    return this.#d.settings.trustOf(project) === 'trusted' ? 'approve' : 'deny';
  }

  #spec(cwd: string, model: LaunchSpec['model'], session: LaunchSpec['session'], place: Place, name?: string): SessionSpec {
    const worktree = place.worktrees.of(cwd);
    return {
      // A worktree's `.pi/` is the project's own, so the project's trust decision covers it.
      cwd, model, session, name, sessionDir: place.sessionsDir, trust: this.#trust(cwd, worktree?.project), piPackage: this.#d.resources.piPackage,
      ...(worktree ? { worktree: { root: worktree.root, branch: worktree.branch, project: worktree.project } } : {}),
    };
  }

  /**
   * Starts a process.
   * @param synced pi's settings.json on the host was just written (by `restartAll`).
   * @param launch The container, when it was just prepared.
   */
  async #spawn(spec: SessionSpec, synced = false, launch?: SandboxLaunch): Promise<PiProcess> {
    const configuration = this.#configuration;
    const place = this.#d.places.of(spec.sessionDir);
    const agent = this.#d.settings.agent();
    const [base, apiKeys, mcp, box, token] = await Promise.all([
      this.#d.baseEnv,
      this.#d.secrets.envKeys(),
      this.#d.mcp.launchServers(),
      place.sandbox ? (launch ?? this.#d.sandbox.prepare(place)) : null,
      place.sandbox && agent.sandboxGithub ? this.#d.sandbox.githubToken() : null,
      place.sandbox || !synced ? this.syncPiSettings(place) : null,
    ]);
    const toPi = box ? guestPath : (file: string) => file;
    const env = buildPiEnv({
      apiKeys,
      subagentDepth: agent.subagentDepth,
      web: agent.webTools,
      browser: agent.browserTools,
      agentDir: box?.agentDir ?? place.agentDir,
      sessionsDir: toPi(place.sessionsDir),
      worktreesDir: toPi(place.worktrees.dir),
      // Nothing of the host's environment enters a container: it may hold secrets, and its PATH means nothing there.
      ...(box
        ? { base: {}, binDir: null, platform: 'linux', mcp: JSON.parse(box.reach(JSON.stringify(mcp))) as McpLaunchServer[] }
        : { base, binDir: this.#d.resources.binDir, platform: this.#d.platform, mcp }),
    });
    if (box) env['GIT_TERMINAL_PROMPT'] = '0';
    if (token) env['GH_TOKEN'] = token;
    const proc = unwrap(await this.#d.host.start({
      entry: box?.entry ?? this.#d.resources.piEntry,
      cwd: toPi(spec.cwd),
      args: buildPiArgs(named({ ...spec, piPackage: box?.piPackage ?? spec.piPackage }, toPi)),
      env,
      ...(box ? { container: box.container } : {}),
    }));
    if (spec.name && spec.session && 'id' in spec.session) {
      const renamed = await proc.request('set_session_name', { name: spec.name });
      if (!renamed.ok) {
        await this.#d.host.stop(proc);
        unwrap(renamed);
      }
    }
    if (proc.sessionId) this.#parked.delete(proc.sessionId);
    const outdated = configuration !== this.#configuration;
    this.#procs.set(proc, { spec, lastActive: this.#clock.now(), restartPending: outdated, prompting: 0 });
    // Later: the caller's own requests go first.
    if (outdated) setImmediate(() => this.#restartIfPending(proc));
    this.armIdle();
    // The state came before the record of the process.
    if (proc.sessionId) this.#keepUnsaved(proc.sessionId);
    this.#onStatus(proc);
    return proc;
  }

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

  /** Stopping the process now would end work: its own, or that of a request it has not answered. */
  #inUse(proc: PiProcess, rec: ProcRecord): boolean {
    return proc.held || proc.compacting || proc.client.busy || rec.moving === true || rec.prompting > 0;
  }

  #candidates(): Array<{ proc: PiProcess; lastActive: number; busy: boolean }> {
    const out: Array<{ proc: PiProcess; lastActive: number; busy: boolean }> = [];
    for (const [proc, rec] of this.#procs) {
      if (proc.phase !== 'ready' || proc.stopping) continue;
      out.push({ proc, lastActive: rec.lastActive, busy: this.#inUse(proc, rec) || proc.state?.isCompacting === true || rec.restartPending });
    }
    return out;
  }

  /**
   * The model a session runs on when it starts again: its own while it is still available (nullcode
   * offers the provider, the provider has a key and its list has the model), else the default model
   * from the settings (an old chat, a removed key), or a connected one when that cannot answer either.
   */
  #runnable(model: { provider: string; id: string } | null | undefined, level: ThinkingLevel): LaunchModel {
    if (model && this.#d.secrets.hasKey(model.provider) && this.#d.catalog.find(modelRef(model.provider, model.id))) {
      return { provider: model.provider, id: model.id, level };
    }
    const { catalog, secrets, settings } = this.#d;
    return { ...parseModelRef(connectedModel(settings.get().defaultModel, catalog.state.models, (p) => secrets.hasKey(p))), level };
  }

  /** How to start a process's session again: same file (or id when it has none yet), current model and effort. */
  #resumeSpec(proc: PiProcess, rec: ProcRecord): SessionSpec {
    const state = proc.state;
    const model = this.#runnable(state?.model ?? rec.spec.model, this.#effort(proc, rec));
    const session: LaunchSpec['session'] = state?.sessionFile && existsSync(state.sessionFile) ? { file: state.sessionFile } : state ? { id: state.sessionId } : rec.spec.session;
    return { ...rec.spec, model, session, name: state?.sessionName };
  }

  /**
   * Forgets a process that stops or stopped; with `park`, its session restarts on the next call.
   * @returns The process's resume spec, or null when the service did not start it.
   */
  #retire(proc: PiProcess, park: boolean): SessionSpec | null {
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
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new AppFailure('folder-missing', `the folder of this session no longer exists: ${cwd}`, { cwd });
      if (parked) {
        // Launch flags (trust, extensions) follow the current settings, as on any restart.
        const session: LaunchSpec['session'] = saved ? { file: saved.file } : parked.session;
        return this.#spawn(this.#spec(parked.cwd, this.#runnable(parked.model, parked.model.level), session, this.#d.places.of(parked.sessionDir), parked.name));
      }
      const settings = this.#d.settings.get();
      // Off in the file of a model without thinking is pi's, not the user's.
      const clamped = saved!.thinkingLevel === 'off' && saved!.model && this.#d.catalog.find(modelRef(saved!.model.provider, saved!.model.id))?.reasoning === false;
      const model = this.#runnable(saved!.model, (clamped ? null : saved!.thinkingLevel) ?? settings.defaultEffort);
      return this.#spawn(this.#spec(saved!.cwd, model, { file: saved!.file }, this.#d.places.of(path.dirname(saved!.file))));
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
    const rec = this.#procs.get(proc);
    if (!rec?.restartPending || proc.stopping || this.#inUse(proc, rec)) return false;
    void this.#restartLogged(proc);
    return true;
  }

  /**
   * Replaces a process with a fresh one for the same session, optionally on another model, in
   * another cwd or in another place (a worktree, a sandbox: only before the session has a file,
   * whose header pi writes then).
   * Launch flags (trust, extensions) follow the current settings.
   * @param synced pi's settings.json was just written.
   */
  async #restart(proc: PiProcess, change: { model?: LaunchModel; cwd?: string; place?: Place; launch?: SandboxLaunch | undefined }, synced = false): Promise<PiProcess> {
    const previousId = proc.sessionId;
    const run = (async () => {
      // Parked first: if the new process fails to start, the next call on the session starts it again.
      const resume = this.#retire(proc, true);
      if (!resume) throw new AppFailure('pi-exited', 'the pi process of this session has stopped');
      const spec = this.#spec(change.cwd ?? resume.cwd, change.model ?? resume.model, resume.session, change.place ?? this.#d.places.of(resume.sessionDir), resume.name);
      if ((change.cwd || change.place) && previousId) this.#parked.set(previousId, spec);
      await this.#d.host.stop(proc);
      return this.#spawn(spec, synced, change.launch);
    })();
    const next = previousId ? await this.#hold(previousId, run) : await run;
    if (previousId && next.sessionId && next.sessionId !== previousId) this.emit('session.replaced', { previousId, sessionId: next.sessionId, reason: 'restart' });
    return next;
  }

  /** Queues `restartAll` after a change that pi reads only at startup (keys, Agent settings, trust, models.json). */
  #reconfigure(): void {
    this.#configuration++;
    this.#reconfiguring = this.#reconfiguring.then(() => this.restartAll()).catch((error: unknown) => console.error(`nullcode: restart after a settings change failed: ${errorMessage(error)}`));
  }

  /** Re-reads the process's session file in the index (the whole dir when pi has not named one). */
  #refreshIndex(proc: PiProcess): Promise<boolean> {
    const file = proc.state?.sessionFile;
    return this.#d.index.refresh(file ? [file] : undefined);
  }

  async #pushStats(proc: PiProcess): Promise<void> {
    const result = await proc.request('get_session_stats', {});
    if (result.ok && proc.sessionId) this.emit('session.stats', { sessionId: proc.sessionId, stats: result.value });
  }

  #onStatus(proc: PiProcess): void {
    const sessionId = proc.sessionId;
    if (!sessionId) return;
    const status: SessionRunStatus = proc.phase === 'exited' ? 'stopped' : proc.phase === 'starting' ? 'starting' : workStatus(proc);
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
      case 'processes':
        // The host's last word on an exited process: the crash handling decides what comes next.
        if (proc.phase === 'exited') break;
        // The last running subagent or process of an idle session ended: a pending restart or the idle timer can go on.
        if (!proc.held && !this.#restartIfPending(proc)) this.armIdle();
        break;
      case 'session_info_changed':
        void this.#refreshIndex(proc);
        break;
      default:
        break;
    }
  }
}

function workStatus(proc: PiProcess): SessionRunStatus {
  return proc.streaming ? 'streaming' : proc.busy || proc.compacting ? 'background' : 'idle';
}

/**
 * Unwraps a pi result inside the main process; failures become `AppFailure` and reach the
 * renderer as a typed `Result` at the IPC edge.
 */
export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new AppFailure(result.error.code, result.error.message, result.error.detail);
  return result.value;
}
