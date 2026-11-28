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
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  // Every input of the branding: a change to any of them rebuilds the copy.
  const stampFile = path.join(path.dirname(bundle), 'stamp');
  const stamp = sha256Hex(Buffer.concat([await readFile(path.join(ICON_DIR, 'icon.icns')), Buffer.from(JSON.stringify(DEV_PLIST) + brandMacBundle.toString())]));
  if (existsSync(executable) && existsSync(stampFile) && (await readFile(stampFile, 'utf8')) === stamp) return executable;

  await rm(path.dirname(path.dirname(bundle)), { recursive: true, force: true });
  await mkdir(path.dirname(bundle), { recursive: true });
  // -c clones on APFS (no extra disk space); -R keeps the frameworks' symlinks.
  execFileSync('cp', ['-cR', path.resolve(binary, '..', '..', '..'), bundle]);
  await brandMacBundle(path.join(bundle, 'Contents'), DEV_PLIST);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' });
  await writeFile(stampFile, stamp);
  console.log(`dev-app: ${path.relative(ROOT, bundle)}`);
  return executable;
}

if (import.meta.main) {
  await build();
  const result = spawnSync(await devElectron(), ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
