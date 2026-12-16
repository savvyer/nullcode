/**
 * pi and nullcode's extensions as plain files, for the containers: in a packaged app they lie in
 * app.asar, which only Electron can read. One folder per content (`<userData>/sandbox-runtime/<hash>/`),
 * so an app update or a rebuild gets a new one; containers mount the parent read-only and stay.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findPackageFile } from '../paths.ts';
import { PI_RUNTIME, PI_RUNTIME_SKIPPED } from '../pi/runtime.ts';

const PI_PACKAGE = 'pi-package';
const ENTRY = ['node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'rpc-entry.js'];

export interface SandboxRuntime {
  /** Folder name in the runtime folder. */
  name: string;
  /** Relative to the runtime folder, with `/`. */
  entry: string;
  piPackage: string;
}

/** Not `fs.cp`: it bypasses Electron's reader of app.asar. */
async function copy(from: string, to: string): Promise<void> {
  if (!(await stat(from)).isDirectory()) {
    await mkdir(path.dirname(to), { recursive: true });
    await writeFile(to, await readFile(from));
    return;
  }
  for (const name of await readdir(from)) {
    if ((PI_RUNTIME_SKIPPED.dirs as readonly string[]).includes(name) || PI_RUNTIME_SKIPPED.files.test(name)) continue;
    await copy(path.join(from, name), path.join(to, name));
  }
}

async function hashFiles(dir: string, hash: ReturnType<typeof createHash>): Promise<void> {
  for (const name of (await readdir(dir)).sort()) {
    const full = path.join(dir, name);
    hash.update(`${name}\0`);
    if ((await stat(full)).isDirectory()) await hashFiles(full, hash);
    else hash.update(await readFile(full));
  }
}

/**
 * Makes the runtime unless it is there, and removes older ones.
 * @param source `piPackageDir`: pi-coding-agent's folder; `piPackage`: the built pi-package/.
 */
export async function prepareRuntime(dir: string, source: { piPackageDir: string; piPackage: string }): Promise<SandboxRuntime> {
  const hash = createHash('sha256').update(await readFile(path.join(source.piPackageDir, 'package.json')));
  await hashFiles(source.piPackage, hash);
  const name = hash.digest('hex').slice(0, 16);
  const target = path.join(dir, name);
  if (!existsSync(target)) {
    const draft = `${target}.${process.pid}.tmp`;
    await rm(draft, { recursive: true, force: true });
    for (const [pkg, paths] of PI_RUNTIME) {
      const manifest = findPackageFile(source.piPackageDir, pkg, 'package.json');
      if (!manifest) throw new Error(`${pkg} is not installed next to pi`);
      const from = await realpath(path.dirname(manifest)).catch(() => path.dirname(manifest));
      for (const part of paths ?? ['.']) await copy(path.join(from, part), path.join(draft, 'node_modules', ...pkg.split('/'), part));
    }
    await copy(source.piPackage, path.join(draft, PI_PACKAGE));
    await rename(draft, target);
  }
  for (const other of await readdir(dir)) if (other !== name) await rm(path.join(dir, other), { recursive: true, force: true });
  return { name, entry: [name, ...ENTRY].join('/'), piPackage: `${name}/${PI_PACKAGE}` };
}
