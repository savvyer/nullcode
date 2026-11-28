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
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, ICON_DIR, ROOT } from './build.mjs';
import { sha256Hex } from './fetch-tools.mjs';
import { brandMacBundle, electronVersion } from './package.mjs';

const require = createRequire(import.meta.url);
/** A separate id from the packaged app, so Launch Services keeps the two apart. */
const DEV_PLIST = { CFBundleIdentifier: 'io.github.savvyer.nullcode.dev' };

/**
 * Returns the Electron executable for checkout runs, creating or refreshing the macOS copy.
 * @returns {Promise<string>}
 */
export async function devElectron() {
  const binary = /** @type {string} */ (require('electron'));
  if (process.platform !== 'darwin') return binary;
  const bundle = path.join(ROOT, 'dist', 'dev', await electronVersion(), 'nullcode.app');
  const executable = path.join(bundle, 'Contents', 'MacOS', 'Electron');
  // NULLCODE_SIGN_IDENTITY as in scripts/package.mjs: a stable signature keeps the Keychain's
  // "Always Allow" across rebuilds of the copy; an ad-hoc one asks again after each.
  const identity = process.env['NULLCODE_SIGN_IDENTITY'] || '-';
  // Every input of the copy: a change to any of them rebuilds it.
  const stampFile = path.join(path.dirname(bundle), 'stamp');
  const stamp = sha256Hex(Buffer.concat([await readFile(path.join(ICON_DIR, 'icon.icns')), Buffer.from(JSON.stringify(DEV_PLIST) + identity + brandMacBundle.toString())]));
  if (existsSync(executable) && existsSync(stampFile) && (await readFile(stampFile, 'utf8')) === stamp) return executable;

  // Built beside and swapped in, so a concurrent run never sees a half-made copy.
  const parent = path.join(ROOT, 'dist', 'dev');
  const target = path.dirname(bundle);
  await mkdir(parent, { recursive: true });
  const work = await mkdtemp(path.join(parent, '.new-'));
  try {
    const fresh = path.join(work, 'nullcode.app');
    // -c clones on APFS (no extra disk space); -R keeps the frameworks' symlinks.
    execFileSync('cp', ['-cR', path.resolve(binary, '..', '..', '..'), fresh]);
    await brandMacBundle(path.join(fresh, 'Contents'), DEV_PLIST);
    execFileSync('codesign', ['--force', '--deep', '--sign', identity, fresh], { stdio: ['ignore', 'ignore', 'inherit'] });
    await writeFile(path.join(work, 'stamp'), stamp);
    await rm(target, { recursive: true, force: true });
    try {
      await rename(work, target);
    } catch (error) {
      // Another run swapped in the same copy first.
      if (!existsSync(stampFile) || (await readFile(stampFile, 'utf8')) !== stamp) throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  // Copies for other Electron versions (.new-* may be another run's work in progress).
  for (const entry of await readdir(parent)) {
    if (entry !== path.basename(target) && !entry.startsWith('.new-')) await rm(path.join(parent, entry), { recursive: true, force: true });
  }
  console.log(`dev-app: ${path.relative(ROOT, bundle)}`);
  return executable;
}

if (import.meta.main) {
  await build();
  const result = spawnSync(await devElectron(), ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
  if (result.error) console.error(`dev-app: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
}
