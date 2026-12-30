/**
 * Updates, only on the user's word: "Check for updates" in Settings makes one request to GitHub's
 * "latest release" endpoint, "Update" fetches this platform's file, checks it against the SHA-256
 * GitHub lists and hands it to the platform's installer (src/main/update-install.ts). No check at start, no polling.
 */
import { createHash } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { UpdateCheck, UpdateState } from '../shared/api.ts';
import { Emitter } from '../shared/emitter.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { RELEASE_EXTS, RELEASES_REPO, releaseFileName, REPO_URL, UPDATE_ONLY_EXT } from '../shared/release.ts';
import { isRecord } from './fs-util.ts';
import { fetchJson, type FetchLike } from './http.ts';

export interface ReleaseSource {
  latestUrl: string;
  /** A release's file is at `<downloads>/v<version>/<name>`. */
  downloads: string;
}

/** GitHub's latest published release (drafts and prereleases excluded); public, no credentials. */
export const GITHUB_RELEASES: ReleaseSource = {
  latestUrl: `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`,
  downloads: `${REPO_URL}/releases/download`,
};
const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/;
const MAX_UPDATE_BYTES = 1024 ** 3;
const STALL_MS = 60_000;
const PROGRESS_MS = 200;

export interface UpdateFile {
  version: string;
  name: string;
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateInstaller {
  /** The release file type it installs. */
  ext: string;
  /** Ends with the app quitting; rejects when the update could not be installed and the app goes on. */
  install(file: string, update: UpdateFile): Promise<void>;
}

/** @returns Negative, 0 or positive like a sort comparator; null when either is not plain `major.minor.patch`. */
export function compareVersions(a: string, b: string): number | null {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d !== 0) return d;
  }
  return 0;
}

export interface UpdateCheckOptions {
  fetch: FetchLike;
  source: ReleaseSource;
  currentVersion: string;
  platform: string;
  arch: string;
  /** The file type the app can install itself; null when it cannot. */
  installs: string | null;
}

/** `file`: what the app would install; null when it cannot, or the release does not have it with a hash. */
export async function checkForUpdate(o: UpdateCheckOptions): Promise<{ release: UpdateCheck; file: UpdateFile | null }> {
  let body: unknown;
  try {
    body = await fetchJson(o.fetch, o.source.latestUrl, { accept: 'application/vnd.github+json', headers: { 'x-github-api-version': '2022-11-28' }, maxBytes: 2 * 1024 * 1024 });
  } catch (error) {
    throw new AppFailure('network', errorMessage(error));
  }
  if (!isRecord(body) || typeof body['tag_name'] !== 'string') throw new AppFailure('network', 'unexpected release: no tag_name');
  const latest = body['tag_name'].replace(/^v/, '');
  const order = compareVersions(latest, o.currentVersion);
  if (order === null) throw new AppFailure('network', `unexpected release: cannot compare ${JSON.stringify(body['tag_name'])} with ${o.currentVersion}`);
  const assets = new Map((Array.isArray(body['assets']) ? body['assets'] : []).flatMap((a) => (isRecord(a) && typeof a['name'] === 'string' ? [[a['name'], a] as const] : [])));
  const nameOf = (ext: string) => releaseFileName(latest, o.platform, o.arch, ext);
  const file = order > 0 && o.installs ? updateFile(o.source, latest, nameOf(o.installs), assets.get(nameOf(o.installs))) : null;
  return {
    release: {
      latest,
      newer: order > 0,
      publishedAt: typeof body['published_at'] === 'string' ? body['published_at'] : null,
      assets: (RELEASE_EXTS[o.platform] ?? []).filter((ext) => ext !== UPDATE_ONLY_EXT).map(nameOf).filter((name) => assets.has(name)),
      installable: file !== null,
    },
    file,
  };
}

function updateFile(source: ReleaseSource, version: string, name: string, asset: Record<string, unknown> | undefined): UpdateFile | null {
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(String(asset?.['digest']))?.[1];
  const size = asset?.['size'];
  if (!sha256 || !Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > MAX_UPDATE_BYTES) return null;
  return { version, name, url: `${source.downloads}/v${version}/${name}`, sha256, size: size as number };
}

/** @returns The file in `dir`, which holds nothing else afterwards; it has its name only once size and hash are right. */
export async function downloadUpdate(fetch: FetchLike, update: UpdateFile, dir: string, o: { signal: AbortSignal; onProgress: (received: number) => void; stallMs?: number }): Promise<string> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, update.name);
  const part = `${file}.part`;
  const stall = new AbortController();
  const stallMs = o.stallMs ?? STALL_MS;
  const timer = setTimeout(() => stall.abort(new Error(`no data for ${stallMs / 1000} s`)), stallMs);
  const signal = AbortSignal.any([o.signal, stall.signal]);
  try {
    // GitHub redirects to its file storage; the hash decides what is accepted.
    const response = await fetch(update.url, { method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'follow', signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const hash = createHash('sha256');
    let received = 0;
    const out = await open(part, 'w');
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        signal.throwIfAborted();
        timer.refresh();
        received += chunk.byteLength;
        if (received > update.size) break;
        hash.update(chunk);
        await out.writeFile(chunk);
        o.onProgress(received);
      }
    } finally {
      await out.close();
    }
    signal.throwIfAborted();
    if (received !== update.size) throw new Error(`${update.name}: expected ${update.size} bytes, got ${received > update.size ? 'more' : received}`);
    if (hash.digest('hex') !== update.sha256) throw new Error(`${update.name}: the SHA-256 differs from the release's`);
    await rename(part, file);
    return file;
  } catch (error) {
    await rm(part, { force: true });
    if (o.signal.aborted) throw new AppFailure('cancelled', 'the download was cancelled');
    // Chromium's fetch may report an abort without its reason.
    throw new AppFailure('network', errorMessage(stall.signal.aborted ? stall.signal.reason : error));
  } finally {
    clearTimeout(timer);
  }
}

export interface UpdateServiceOptions extends Omit<UpdateCheckOptions, 'installs'> {
  dir: string;
  /** null when this copy of the app cannot update itself. */
  installer: () => Promise<UpdateInstaller | null>;
}

export class UpdateService extends Emitter<{ state: UpdateState }> {
  #o: UpdateServiceOptions;
  #state: UpdateState = { step: 'idle', release: null, received: 0, total: 0, failed: null };
  #installer: UpdateInstaller | null = null;
  #update: UpdateFile | null = null;
  #file: string | null = null;
  #download: AbortController | null = null;

  constructor(options: UpdateServiceOptions) {
    super();
    this.#o = options;
  }

  get state(): UpdateState {
    return this.#state;
  }

  /** Removes the last update's file. On Windows its installer may still run; then the next start does it. */
  async clean(): Promise<void> {
    if (this.#state.step === 'idle') await rm(this.#o.dir, { recursive: true, force: true }).catch(() => {});
  }

  async check(): Promise<void> {
    const before = this.#state.step;
    if (before !== 'idle' && before !== 'ready') return;
    this.#set({ step: 'checking', failed: null });
    try {
      this.#installer = await this.#o.installer();
      const { release, file } = await checkForUpdate({ ...this.#o, installs: this.#installer?.ext ?? null });
      const same = before === 'ready' && file?.sha256 === this.#update?.sha256;
      this.#update = file;
      this.#set({ step: same ? 'ready' : 'idle', release });
    } catch (error) {
      this.#fail(before, 'check', error);
    }
  }

  async #fetchUpdate(update: UpdateFile): Promise<void> {
    const control = new AbortController();
    this.#download = control;
    this.#set({ step: 'downloading', received: 0, total: update.size, failed: null });
    let shown = 0;
    try {
      this.#file = await downloadUpdate(this.#o.fetch, update, this.#o.dir, {
        signal: control.signal,
        onProgress: (received) => {
          if (Date.now() - shown < PROGRESS_MS) return;
          shown = Date.now();
          this.#set({ received });
        },
      });
      this.#set({ step: 'ready', received: update.size });
    } catch (error) {
      if (control.signal.aborted) this.#set({ step: 'idle' });
      else this.#fail('idle', 'download', error);
    } finally {
      this.#download = null;
    }
  }

  cancel(): void {
    this.#download?.abort();
  }

  /** Downloads the update first, unless an earlier try did. */
  async install(): Promise<void> {
    if (this.#state.step === 'idle' && this.#update) await this.#fetchUpdate(this.#update);
    if (this.#state.step !== 'ready' || !this.#installer || !this.#file || !this.#update) return;
    this.#set({ step: 'installing', failed: null });
    try {
      await this.#installer.install(this.#file, this.#update);
    } catch (error) {
      this.#fail('ready', 'install', error);
    }
  }

  #fail(step: UpdateState['step'], during: 'check' | 'download' | 'install', error: unknown): void {
    this.#set({ step, failed: { during, error: error instanceof AppFailure ? error.error : { code: 'internal', message: errorMessage(error) } } });
  }

  #set(patch: Partial<UpdateState>): void {
    this.#state = { ...this.#state, ...patch };
    this.emit('state', this.#state);
  }
}
