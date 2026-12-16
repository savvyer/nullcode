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
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ADDED_PROVIDERS_FILE } from '../../shared/api.ts';
import { AppFailure, errorMessage } from '../../shared/errors.ts';
import { HOST_ALIAS, hostUrls, loopbackPort, type SandboxStatus } from '../../shared/sandbox.ts';
import { isPathInside, pathKey, writeFileAtomic } from '../fs-util.ts';
import type { PiHost } from '../pi/host.ts';
import { gitInfo } from '../worktrees.ts';
import type { Docker } from './docker.ts';
import { Forwards, type ForwardResult } from './forwards.ts';
import { guestPath } from './guest-path.ts';
import { dockerfile, imageName, RELAY, RELAY_PORT } from './image.ts';
import type { Place, Sandbox } from './places.ts';
import { prepareRuntime, type SandboxRuntime } from './runtime.ts';

const RUNTIME_MOUNT = '/opt/nullcode';
const IMAGE_TIMEOUT_MS = 20 * 60_000;
/** A restart stops pi and starts it again at once: its container must not stop in between. */
const STOP_DELAY_MS = 30_000;
export const LABEL = { data: 'nullcode.data', config: 'nullcode.config' } as const;
/**
 * What pi knows about models, in the agent dir. `models-store.json` is pi's own: llama.cpp's models as
 * the app had pi fetch them (src/main/catalog/llama.ts); without it pi knows none at its start.
 */
const MODEL_FILES = ['models.json', ADDED_PROVIDERS_FILE, 'models-store.json'];

export interface SandboxServiceOptions {
  docker: Docker;
  host: PiHost;
  userData: string;
  runtimeDir: string;
  /** The host's agent dir, whose model files are copied. */
  agentDir: string;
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
 * submodule keeps its git data elsewhere, which comes too. A home folder never comes along because
 * it is a repository itself.
 */
export async function projectFolders(project: string, home: string = os.homedir()): Promise<string[]> {
  if (isPathInside(project, home)) throw new AppFailure('sandbox-failed', `${project} holds the home folder: a sandbox would see all of it`);
  const { root } = await gitInfo(project);
  const top = root && !isPathInside(root, home) ? root : project;
  if (root !== top) return [top];
  const common = await gitOutput(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common && !isPathInside(top, common) ? [top, path.resolve(common)] : [top];
}

function gitOutput(cwd: string | undefined, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', args, { ...(cwd ? { cwd } : {}), timeout: 15_000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
  });
}

export class SandboxService {
  readonly #o: SandboxServiceOptions;
  readonly #dataId: string;
  readonly #image: { name: string; file: string };
  readonly #forwards = new Forwards();
  /** Published relay ports of the containers that run, by container; null with the host's network. */
  readonly #running = new Map<string, number | null>();
  readonly #stopTimers = new Map<string, NodeJS.Timeout>();
  /** The last step on a container; the next one waits for it. */
  readonly #queue = new Map<string, Promise<unknown>>();
  #runtime: Promise<SandboxRuntime> | null = null;
  #building: Promise<void> | null = null;

  constructor(options: SandboxServiceOptions) {
    this.#o = options;
    this.#dataId = dataId(options.userData);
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
    clearTimeout(this.#stopTimers.get(name));
    this.#stopTimers.delete(name);
    try {
      const runtime = await (this.#runtime ??= this.#makeRuntime());
      const native = await this.#o.docker.isNative();
      const reach = native ? (text: string) => text : hostUrls;
      await this.#copyModels(place, reach);
      await this.#serial(name, () => this.#ensureRunning(name, sandbox, native));
      return { container: name, reach, entry: `${RUNTIME_MOUNT}/${runtime.entry}`, piPackage: `${RUNTIME_MOUNT}/${runtime.piPackage}` };
    } catch (error) {
      this.#stopSoon(name);
      if (error instanceof AppFailure) throw error;
      const docker = await this.#o.docker.status().catch(() => 'stopped' as const);
      if (docker !== 'ready') throw new AppFailure('docker-unavailable', docker === 'missing' ? 'the docker command was not found' : docker === 'windows' ? 'Docker runs Windows containers; switch it to Linux containers' : 'Docker is not running', { docker });
      throw new AppFailure('sandbox-failed', errorMessage(error));
    }
  }

  #makeRuntime(): Promise<SandboxRuntime> {
    const made = mkdir(this.#o.runtimeDir, { recursive: true }).then(() => prepareRuntime(this.#o.runtimeDir, this.#o.resources));
    made.catch(() => { this.#runtime = null; });
    return made;
  }

  async #copyModels(place: Place, reach: SandboxLaunch['reach']): Promise<void> {
    for (const name of MODEL_FILES) {
      const text = await readFile(path.join(this.#o.agentDir, name), 'utf8').catch(() => null);
      await writeFileAtomic(path.join(place.agentDir, name), text === null ? '{}' : reach(text));
    }
  }

  #serial<T>(name: string, step: () => Promise<T>): Promise<T> {
    const next = (this.#queue.get(name) ?? Promise.resolve()).then(step, step);
    this.#queue.set(name, next.catch(() => {}));
    return next;
  }

  async #ensureRunning(name: string, sandbox: Sandbox, native: boolean): Promise<void> {
    const { docker } = this.#o;
    const mounts = await this.#mounts(sandbox);
    const config = createHash('sha256').update(JSON.stringify([mounts, native])).digest('hex').slice(0, 16);
    const found = await docker.run(['container', 'inspect', '--format', `{{.State.Running}} {{index .Config.Labels "${LABEL.config}"}}`, name]);
    const [running, made] = found.code === 0 ? found.stdout.split(' ') : [];
    if (running === 'true' && made === config && this.#running.has(name)) return;
    if (made !== undefined && made !== config) await docker.must(['container', 'rm', '-f', name]);
    if (made !== config) {
      await (this.#building ??= this.#buildImage().finally(() => { this.#building = null; }));
      await docker.must([
        'container', 'create', '--init', '--name', name,
        '--label', `${LABEL.data}=${this.#dataId}`, '--label', `${LABEL.config}=${config}`,
        // Without `label=disable` SELinux keeps a container from every mounted folder.
        ...(native ? ['--network', 'host', '--security-opt', 'label=disable'] : ['--hostname', 'sandbox', '--add-host', `${HOST_ALIAS}:host-gateway`, '--publish', `127.0.0.1::${RELAY_PORT}`]),
        ...mountArgs(mounts), this.#image.name, ...(native ? ['sleep', 'infinity'] : ['node', '-e', RELAY]),
      ]);
    }
    if (running !== 'true' || made !== config) await docker.must(['container', 'start', name]);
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
      ...(await projectFolders(sandbox.project)).map((src) => ({ src, dst: guestPath(src) })),
      { src: sandbox.root, dst: guestPath(sandbox.root) },
      { src: this.#o.runtimeDir, dst: RUNTIME_MOUNT, readonly: true },
    ];
  }

  /**
   * The user's name on commits, and GitHub over https with gh's token (`GH_TOKEN`, set only when the
   * user allowed it) for ssh addresses too: no ssh key is in the container.
   */
  async #setUpGit(name: string): Promise<void> {
    const [userName, email] = await Promise.all(['user.name', 'user.email'].map((key) => gitOutput(undefined, ['config', '--global', key])));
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

  #stopSoon(name: string): void {
    clearTimeout(this.#stopTimers.get(name));
    this.#stopTimers.set(name, setTimeout(() => {
      this.#stopTimers.delete(name);
      void this.#serial(name, async () => {
        if (this.#used(name) || !this.#running.has(name)) return;
        this.#forget(name);
        await this.#o.docker.must(['container', 'stop', '--time', '2', name]);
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
  async forward(sandbox: Sandbox, url: string): Promise<ForwardResult | null> {
    const port = loopbackPort(url);
    const name = this.container(sandbox);
    const relay = this.#running.get(name);
    return port === null || !relay ? null : this.#forwards.ensure(name, relay, port);
  }

  /** Stops containers a crash left running. */
  async sweep(): Promise<void> {
    const r = await this.#o.docker.run(['container', 'ls', '--format', '{{.Names}}', '--filter', `label=${LABEL.data}=${this.#dataId}`]).catch(() => null);
    await Promise.all((r?.code === 0 ? r.stdout.split('\n').filter(Boolean) : []).map((name) => this.#serial(name, async () => {
      if (!this.#used(name) && !this.#running.has(name)) await this.#o.docker.run(['container', 'stop', '--time', '2', name]);
    })));
  }

  /** After the host stopped every pi; the containers stop without holding up the quit. */
  shutdown(): void {
    for (const timer of this.#stopTimers.values()) clearTimeout(timer);
    this.#forwards.close();
    const names = [...this.#running.keys()];
    this.#running.clear();
    if (names.length > 0) this.#o.docker.detach(['container', 'stop', '--time', '2', ...names]);
  }
}
