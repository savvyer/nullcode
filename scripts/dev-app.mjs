#!/usr/bin/env node
/**
 * The Electron binary that `pnpm dev` and `pnpm start` launch. On macOS that is a copy of
 * Electron.app in dist/dev/ whose Info.plist and icon say nullcode, so the menu bar, Cmd+Tab and
 * Finder show nullcode instead of Electron. The executable keeps its name `Electron`: Electron
 * derives `app.isPackaged` from it, and a checkout run must stay unpackaged. Elsewhere it is the
 * electron package's own binary.
 *
 * Usage as a script: node scripts/dev-app.mjs [electron args...] builds out/ and runs the app
 * (`pnpm start`), exiting with its code.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, ICON_DIR, ROOT } from './build.mjs';
import { sha256Hex } from './fetch-tools.mjs';
import { brandMacBundle, electronVersion } from './package.mjs';

const require = createRequire(import.meta.url);
/** A separate id from the packaged app, so Launch Services keeps the two apart. */
const DEV_PLIST = { CFBundleIdentifier: 'io.github.savvyer.nullcode.dev' };
/** Age after which a dist/dev/.new-* work folder counts as abandoned. */
const STALE_WORK_MS = 10 * 60_000;

/**
 * Returns the Electron executable for checkout runs, creating or refreshing the macOS copy.
 * @returns {Promise<string>}
 */
export async function devElectron() {
  const binary = /** @type {string} */ (require('electron'));
  if (process.platform !== 'darwin') return binary;
  // NULLCODE_SIGN_IDENTITY as in scripts/package.mjs: a stable signature keeps the Keychain's
  // "Always Allow" across rebuilds of the copy; an ad-hoc one asks again after each.
  const identity = process.env['NULLCODE_SIGN_IDENTITY'] || '-';
  // The copy's folder is named after every input, so a change builds a new copy beside the old
  // one instead of replacing a copy that may be running.
  const inputs = [await electronVersion(), identity, JSON.stringify(DEV_PLIST), brandMacBundle.toString()].join('\n');
  const key = sha256Hex(Buffer.concat([Buffer.from(inputs), await readFile(path.join(ICON_DIR, 'icon.icns'))])).slice(0, 16);
  const parent = path.join(ROOT, 'dist', 'dev');
  const target = path.join(parent, key);
  const executable = path.join(target, 'nullcode.app', 'Contents', 'MacOS', 'Electron');
  if (existsSync(executable)) return executable;

  // Built in a work folder and renamed in whole, so no run sees a half-made copy.
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(path.join(parent, '.new-'));
  try {
    const fresh = path.join(work, 'nullcode.app');
    // -c clones on APFS (no extra disk space); -R keeps the frameworks' symlinks.
    execFileSync('cp', ['-cR', path.resolve(binary, '..', '..', '..'), fresh]);
    await brandMacBundle(path.join(fresh, 'Contents'), DEV_PLIST);
    execFileSync('codesign', ['--force', '--deep', '--sign', identity, fresh], { stdio: ['ignore', 'ignore', 'inherit'] });
    try {
      await rename(work, target);
    } catch (error) {
      // Another run renamed the same copy in first.
      if (!existsSync(executable)) throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  // Older copies, unless a process still runs from one; a .new-* folder is another run's work in
  // progress until it is older than any build takes (then a run that was interrupted left it).
  for (const entry of await readdir(parent)) {
    const dir = path.join(parent, entry);
    if (entry === key) continue;
    // A missing entry (stat fails) was renamed or removed by another run meanwhile.
    const modified = await stat(dir).then((info) => info.mtimeMs, () => null);
    if (modified === null || (entry.startsWith('.new-') && Date.now() - modified < STALE_WORK_MS)) continue;
    // pgrep -f takes an extended regex: the path is escaped to match literally.
    if (spawnSync('pgrep', ['-f', `${dir}/`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')], { stdio: 'ignore' }).status === 0) continue;
    await rm(dir, { recursive: true, force: true });
  }
  console.log(`dev-app: ${path.relative(ROOT, target)}/nullcode.app`);
  return executable;
}

if (import.meta.main) {
  await build();
  const result = spawnSync(await devElectron(), ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
  if (result.error) console.error(`dev-app: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}
