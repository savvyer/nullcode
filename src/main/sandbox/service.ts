/**
 * One container per sandboxed project (src/main/sandbox/places.ts), shared by its sessions; sessions
 * without a project folder share one. It sees the project folder (its whole repository, whose `.git`
 * git needs), the sandbox's own place and, read-only, pi. Nothing else of the host is in it, and the
 * host's environment does not reach it.
 *
 * It guards against accidents, not attacks: the project folder stays writable, hooks and scripts in
 * it included, and the network is open.
 *
 * Loopback: on Linux the container shares the host's network, so `localhost` is the same on both
 * sides. Elsewhere containers run in a virtual machine: addresses of the host's own servers are
 * rewritten (`hostUrls`) and ports of the container forwarded (src/main/sandbox/forwards.ts). Docker
 * Engine on Linux could not do that: there the host's loopback is out of a container's reach.
 *
 * A container runs while a pi runs in it. Packages the agent installed live in it until it is reset:
 * nothing else removes or replaces it, unless the folders it must see change.
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ADDED_PROVIDERS_FILE } from '../../shared/api.ts';
import { AppFailure, errorMessage } from '../../shared/errors.ts';
import { HOST_ALIAS, hostUrls, loopbackPort, type SandboxStatus } from '../../shared/sandbox.ts';
import { isPathInside, pathKey, writeFileAtomic } from '../fs-util.ts';
import type { DataPaths } from '../paths.ts';
import type { PiHost } from '../pi/host.ts';
import { gitOrNull } from '../worktrees.ts';
import { githubToken, type Docker } from './docker.ts';
import { Forwards, type ForwardResult } from './forwards.ts';
import { guestPath } from './guest-path.ts';
import { dockerfile, imageName, RELAY, RELAY_PORT } from './image.ts';
import type { Place, Sandbox } from './places.ts';
import { prepareRuntime, type SandboxRuntime } from './runtime.ts';

const RUNTIME_MOUNT = '/opt/nullcode';
const IMAGE_TIMEOUT_MS = 20 * 60_000;
/** Longer than a prepared container may wait for its pi: for git to make a worktree, then for pi's start limit. */
const STOP_DELAY_MS = 2 * 60_000;
export const LABEL = { data: 'nullcode.data', config: 'nullcode.config' } as const;
/**
 * What pi knows about models, in the agent dir. `models-store.json` is pi's own: llama.cpp's models as
 * the app had pi fetch them (src/main/catalog/llama.ts); without it pi knows none at its start.
 */
const MODEL_FILES = ['models.json', ADDED_PROVIDERS_FILE, 'models-store.json'];
/** What the user may have put into the agent dir. The rest stays out: pi keeps credentials there too. */
const USER_FILES = /^((AGENTS(\.override)?|CLAUDE|SYSTEM|APPEND_SYSTEM)\.md|skills|prompts)$/i;

const UNAVAILABLE = {
  missing: 'the docker command was not found',
  stopped: 'Docker is not running',
  windows: 'Docker runs Windows containers; switch it to Linux containers',
} as const;

export interface SandboxServiceOptions {
  docker: Docker;
  host: PiHost;
  paths: Pick<DataPaths, 'userData' | 'agentDir' | 'sandboxRuntimeDir'>;
  resources: { piPackageDir: string; piPackage: string };
}

/** How pi is started in a container; paths are the container's. */
export interface SandboxLaunch {
  container: string;
  entry: string;
  piPackage: string;
  /** An address in pi's configuration as the container reaches it. */
  reach(text: string): string;
}

interface Mount { src: string; dst: string; readonly?: boolean }

/** One field of `--mount` is CSV: a comma or a quote in a path needs quoting. */
const csv = (field: string) => (/[",\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field);

/** Marks the containers of one profile: a development build must not stop the installed app's. */
export const dataId = (userData: string) => createHash('sha256').update(pathKey(userData)).digest('hex').slice(0, 8);

export function mountArgs(mounts: readonly Mount[]): string[] {
  return mounts.flatMap((m) => ['--mount', ['type=bind', csv(`src=${m.src}`), csv(`dst=${m.dst}`), ...(m.readonly ? ['readonly'] : [])].join(',')]);
}

/**
 * The folders of the project a container gets. A repository is mounted whole; a linked worktree or
 * submodule keeps its git data elsewhere, which comes too.
 * @param secret Folders a sandbox must never see whole (the home folder, userData): a repository
 *   around one of them is not mounted, only the project folder in it.
 */
export async function projectFolders(project: string, secret: readonly string[]): Promise<string[]> {
  const holds = (folder: string) => secret.find((s) => isPathInside(folder, s));
  const held = holds(project);
  if (held) throw new AppFailure('sandbox-failed', `${project} holds ${held}: a sandbox would see all of it`);
  const found = await gitOrNull(project, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  const [root, common] = found?.split('\n').map((line) => path.resolve(line)) ?? [];
  if (!root || !common || holds(root)) return [project];
  return isPathInside(root, common) ? [root] : [root, common];
}

export class SandboxService {
  readonly #o: SandboxServiceOptions;
  readonly #dataId: string;
  /** As project folders are kept: /home may be a link. */
  readonly #home = realpathSync(os.homedir());
  readonly #image: { name: string; file: string };
  readonly #forwards = new Forwards();
  /** Published relay ports of the containers that run, by container; null with the host's network. */
  readonly #running = new Map<string, number | null>();
  readonly #stopTimers = new Map<string, NodeJS.Timeout>();
  /** The last step on a container; the next one waits for it. */
  readonly #queue = new Map<string, Promise<unknown>>();
  #runtime: Promise<SandboxRuntime> | null = null;
  #building: Promise<void> | null = null;
  #native: Promise<boolean> | null = null;

  constructor(options: SandboxServiceOptions) {
    this.#o = options;
    this.#dataId = dataId(options.paths.userData);
    const user = os.userInfo();
    // Windows has no ids (-1); files there belong to the user whoever writes them in a container.
    const file = dockerfile(process.versions.node, user.uid >= 0 ? user.uid : 1000, user.gid >= 0 ? user.gid : 1000);
    this.#image = { name: imageName(file), file };
    options.host.on('status', ({ process: proc }) => {
      if (proc.phase === 'exited' && proc.options.container) this.#stopSoon(proc.options.container);
    });
  }

  container(sandbox: Sandbox): string {
    return `nullcode-${this.#dataId}-${sandbox.name}`;
  }

  /** The token of the user's `gh` login, or null without one. */
  githubToken(): Promise<string | null> {
    return githubToken(process.env);
  }

  async status(): Promise<SandboxStatus> {
    const docker = await this.#o.docker.status();
    return { docker, image: docker === 'ready' && (await this.#hasImage()) };
  }

  async #hasImage(): Promise<boolean> {
    return (await this.#o.docker.run(['image', 'inspect', '--format', '{{.Id}}', this.#image.name]).catch(() => null))?.code === 0;
  }

  /** Builds the image and starts the project's container, whatever of it is needed. */
  async prepare(place: Place): Promise<SandboxLaunch> {
    const sandbox = place.sandbox;
    if (!sandbox) throw new Error('the host is not a sandbox');
    const name = this.container(sandbox);
    this.#holdRunning(name);
    try {
      const [runtime, native] = await Promise.all([(this.#runtime ??= this.#makeRuntime()), (this.#native ??= this.#o.docker.isNative())]);
      const reach = native ? (text: string) => text : hostUrls;
      await this.#serial(name, () => Promise.all([this.#syncAgentDir(place, reach), this.#ensureRunning(name, sandbox, native)]));
      return { container: name, reach, entry: `${RUNTIME_MOUNT}/${runtime.entry}`, piPackage: `${RUNTIME_MOUNT}/${runtime.piPackage}` };
    } catch (error) {
      // Another engine may answer the next time.
      this.#native = null;
      if (error instanceof AppFailure) throw error;
      const docker = await this.#o.docker.status().catch(() => 'stopped' as const);
      if (docker !== 'ready') throw new AppFailure('docker-unavailable', UNAVAILABLE[docker]);
      throw new AppFailure('sandbox-failed', errorMessage(error));
    } finally {
      // Its pi may never start; while one runs the timer does nothing.
      this.#stopSoon(name);
    }
  }

  #makeRuntime(): Promise<SandboxRuntime> {
    const made = mkdir(this.#o.paths.sandboxRuntimeDir, { recursive: true }).then(() => prepareRuntime(this.#o.paths.sandboxRuntimeDir, this.#o.resources));
    made.catch(() => { this.#runtime = null; });
    return made;
  }

  /** Makes the sandbox's agent dir show what the host's does, but for settings.json (`syncPiSettings`). */
  async #syncAgentDir(place: Place, reach: SandboxLaunch['reach']): Promise<void> {
    const from = this.#o.paths.agentDir;
    await Promise.all(MODEL_FILES.map(async (name) => {
      const [text, old] = await Promise.all([from, place.agentDir].map((dir) => readFile(path.join(dir, name), 'utf8').catch(() => null)));
      const next = text === null || text === undefined ? '{}' : reach(text);
      if (next !== old) await writeFileAtomic(path.join(place.agentDir, name), next);
    }));
    const [ours, theirs] = await Promise.all([from, place.agentDir].map(async (dir) => (await readdir(dir).catch(() => [])).filter((name) => USER_FILES.test(name))));
    for (const name of theirs!) await rm(path.join(place.agentDir, name), { recursive: true, force: true });
    for (const name of ours!) {
      await cp(path.join(from, name), path.join(place.agentDir, name), { recursive: true, dereference: true })
        .catch((error: unknown) => console.error(`nullcode: ${name} of pi's folder is not whole in the sandbox: ${errorMessage(error)}`));
    }
  }

  #serial<T>(name: string, step: () => Promise<T>): Promise<T> {
    const next = (this.#queue.get(name) ?? Promise.resolve()).then(step, step);
    this.#queue.set(name, next.catch(() => {}));
    return next;
  }

  async #ensureRunning(name: string, sandbox: Sandbox, native: boolean): Promise<void> {
    const { docker } = this.#o;
    const [mounts, found] = await Promise.all([
      this.#mounts(sandbox),
      docker.run(['container', 'inspect', '--format', `{{.State.Running}} {{index .Config.Labels "${LABEL.config}"}}`, name]),
    ]);
    const config = createHash('sha256').update(JSON.stringify([mounts, native])).digest('hex').slice(0, 16);
    const [running, made] = found.code === 0 ? found.stdout.split(' ') : [];
    // One in use is kept even when its folders changed: a new one would end the agents in it.
    const current = made === config || (made !== undefined && this.#used(name));
    if (current && running === 'true' && this.#running.has(name)) return;
    if (!current) {
      if (made !== undefined) await docker.must(['container', 'rm', '-f', name]);
      await (this.#building ??= this.#buildImage().finally(() => { this.#building = null; }));
      await docker.must([
        'container', 'create', '--init', '--name', name,
        '--label', `${LABEL.data}=${this.#dataId}`, '--label', `${LABEL.config}=${config}`,
        // Without `label=disable` SELinux keeps a container from every mounted folder.
        ...(native ? ['--network', 'host', '--security-opt', 'label=disable'] : ['--hostname', 'sandbox', '--add-host', `${HOST_ALIAS}:host-gateway`, '--publish', `127.0.0.1::${RELAY_PORT}`]),
        ...mountArgs(mounts), this.#image.name, ...(native ? ['sleep', 'infinity'] : ['node', '-e', RELAY]),
      ]);
    }
    if (!current || running !== 'true') await docker.must(['container', 'start', name]);
    const port = native ? null : Number(/:(\d+)$/m.exec(await docker.must(['container', 'port', name, `${RELAY_PORT}/tcp`]))?.[1]);
    if (port === 0 || Number.isNaN(port)) throw new Error(`container ${name} published no port`);
    await this.#setUpGit(name);
    this.#running.set(name, port);
  }

  async #buildImage(): Promise<void> {
    if (await this.#hasImage()) return;
    await this.#o.docker.must(['build', '--tag', this.#image.name, '-'], { input: this.#image.file, timeoutMs: IMAGE_TIMEOUT_MS });
  }

  async #mounts(sandbox: Sandbox): Promise<Mount[]> {
    return [
      ...(await projectFolders(sandbox.project, [this.#home, this.#o.paths.userData])).map((src) => ({ src, dst: guestPath(src) })),
      { src: sandbox.root, dst: guestPath(sandbox.root) },
      { src: this.#o.paths.sandboxRuntimeDir, dst: RUNTIME_MOUNT, readonly: true },
    ];
  }

  /**
   * The user's name on commits, and GitHub over https with gh's token (`GH_TOKEN`, set only when the
   * user allowed it) for ssh addresses too: no ssh key is in the container.
   */
  async #setUpGit(name: string): Promise<void> {
    const [userName, email] = await Promise.all(['user.name', 'user.email'].map((key) => gitOrNull(os.homedir(), ['config', '--global', key])));
    const script = [
      'set -e',
      'g() { git config --global "$@"; }',
      'g --replace-all safe.directory "*"',
      'g --replace-all credential.https://github.com.helper "!gh auth git-credential"',
      'g --replace-all url.https://github.com/.insteadOf git@github.com:',
      'g --add url.https://github.com/.insteadOf ssh://git@github.com/',
      '[ -z "$1" ] || g user.name "$1"',
      '[ -z "$2" ] || g user.email "$2"',
    ].join('\n');
    await this.#o.docker.must(['exec', name, 'sh', '-c', script, 'sh', userName ?? '', email ?? '']);
  }

  #used(name: string): boolean {
    return this.#o.host.processes.some((p) => p.options.container === name);
  }

  #holdRunning(name: string): void {
    clearTimeout(this.#stopTimers.get(name));
    this.#stopTimers.delete(name);
  }

  #stopSoon(name: string): void {
    this.#holdRunning(name);
    this.#stopTimers.set(name, setTimeout(() => {
      this.#stopTimers.delete(name);
      void this.#serial(name, async () => {
        if (this.#used(name) || !this.#running.has(name)) return;
        this.#forget(name);
        await this.#o.docker.must(['container', 'stop', '-t', '2', name]);
      }).catch((error: unknown) => console.error(`nullcode: stopping a sandbox failed: ${errorMessage(error)}`));
    }, STOP_DELAY_MS).unref());
  }

  #forget(name: string): void {
    this.#running.delete(name);
    this.#forwards.close(name);
  }

  /** Removes a project's container with everything installed in it; the next session makes a new one. Its sessions must be stopped. */
  async reset(sandbox: Sandbox): Promise<void> {
    const name = this.container(sandbox);
    await this.#serial(name, async () => {
      if (this.#used(name)) throw new AppFailure('busy', 'stop the sandbox\'s sessions first');
      this.#forget(name);
      const r = await this.#o.docker.run(['container', 'rm', '-f', name]);
      if (r.code !== 0 && !/no such container/i.test(r.stderr)) throw new AppFailure('sandbox-failed', r.stderr);
    });
  }

  /** Makes a loopback URL a page of a sandboxed session asks for reach the container; null for other URLs. */
  forward(sandbox: Sandbox, url: string): Promise<ForwardResult> | null {
    const port = loopbackPort(url);
    const name = this.container(sandbox);
    const relay = this.#running.get(name);
    return port === null || !relay ? null : this.#forwards.ensure(name, relay, port);
  }

  /** Stops containers a crash left running. */
  async sweep(): Promise<void> {
    const r = await this.#o.docker.run(['container', 'ls', '--format', '{{.Names}}', '--filter', `label=${LABEL.data}=${this.#dataId}`]).catch(() => null);
    await Promise.all((r?.code === 0 ? r.stdout.split('\n').filter(Boolean) : []).map((name) => this.#serial(name, async () => {
      if (!this.#used(name) && !this.#running.has(name)) await this.#o.docker.run(['container', 'stop', '-t', '2', name]);
    })));
  }

  /** After the host stopped every pi; the containers stop without holding up the quit. */
  shutdown(): void {
    for (const timer of this.#stopTimers.values()) clearTimeout(timer);
    this.#forwards.close();
    const names = [...this.#running.keys()];
    this.#running.clear();
    if (names.length > 0) this.#o.docker.detach(['container', 'stop', '-t', '2', ...names]);
  }
}
