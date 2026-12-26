import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findPackageFile } from '../paths.ts';

/**
 * What the app loads from pi's packages, checked on pi 1.11.0: its self-contained bundle, the model
 * data the catalog reads (src/main/backend.ts), and the modules the bundle loads from outside
 * itself: jiti (extensions), quickjs-wasi's wasm (codemode), photon (image resizing). The bundle's
 * other outside imports are optional (Bedrock, WebSocket speedups). `null` copies the whole package.
 */
const PI_RUNTIME: ReadonlyArray<readonly [pkg: string, paths: readonly string[] | null]> = [
  ['@earendil-works/pi-coding-agent', ['package.json', 'dist/bundle']],
  ['@earendil-works/pi-ai', ['package.json', 'dist/providers/data']],
  ['jiti', null],
  ['quickjs-wasi', null],
  ['@silvia-odwyer/photon-node', null],
];

/** What starts pi, in a `node_modules` folder `copyPiRuntime` made. */
export const PI_ENTRY = ['@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'rpc-entry.js'];

/** Never loaded. */
const SKIPPED_DIRS = ['node_modules', '.bin'];
const SKIPPED_FILES = /\.(map|d\.ts|d\.mts|d\.cts)$/;

/** Follows symlinks. Not `fs.cp`: it bypasses Electron's reader of app.asar. */
export async function copyTree(from: string, to: string): Promise<void> {
  if (!(await stat(from)).isDirectory()) {
    await mkdir(path.dirname(to), { recursive: true });
    await writeFile(to, await readFile(from));
    return;
  }
  for (const name of await readdir(from)) {
    if (!SKIPPED_DIRS.includes(name) && !SKIPPED_FILES.test(name)) await copyTree(path.join(from, name), path.join(to, name));
  }
}

/** pi and its dependencies, as pi itself resolves them (pnpm keeps them next to it). */
async function runtimePackages(piPackageDir: string): Promise<Array<{ pkg: string; parts: readonly string[]; manifest: string }>> {
  const piDir = await realpath(piPackageDir).catch(() => piPackageDir);
  return PI_RUNTIME.map(([pkg, paths]) => {
    const manifest = findPackageFile(piDir, pkg, 'package.json');
    if (!manifest) throw new Error(`${pkg} is not installed next to pi`);
    return { pkg, parts: paths ?? ['.'], manifest };
  });
}

/** Changes with the version of anything `copyPiRuntime` copies. */
export async function piRuntimeVersion(piPackageDir: string): Promise<string> {
  return (await Promise.all((await runtimePackages(piPackageDir)).map((p) => readFile(p.manifest, 'utf8')))).join('\n');
}

/** Copies pi with what it loads into a `node_modules` folder, for the package and for containers. */
export async function copyPiRuntime(piPackageDir: string, modules: string): Promise<void> {
  for (const { pkg, parts, manifest } of await runtimePackages(piPackageDir)) {
    for (const part of parts) await copyTree(path.join(path.dirname(manifest), part), path.join(modules, ...pkg.split('/'), part));
  }
}
