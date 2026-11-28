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
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, ROOT } from './build.mjs';
import { setPlist } from './package.mjs';

const require = createRequire(import.meta.url);
const ICNS = path.join(ROOT, 'resources', 'icon', 'icon.icns');

/**
 * Returns the Electron executable for checkout runs, creating or refreshing the macOS copy.
 * @returns {Promise<string>}
 */
export async function devElectron() {
  const binary = /** @type {string} */ (require('electron'));
  if (process.platform !== 'darwin') return binary;
  const source = path.resolve(binary, '..', '..', '..');
  const version = JSON.parse(await readFile(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  const bundle = path.join(ROOT, 'dist', 'dev', version, 'nullcode.app');
  const icon = path.join(bundle, 'Contents', 'Resources', 'nullcode.icns');
  const executable = path.join(bundle, 'Contents', 'MacOS', 'Electron');
  if (existsSync(executable) && existsSync(icon) && (await readFile(icon)).equals(await readFile(ICNS))) return executable;

  await rm(path.dirname(path.dirname(bundle)), { recursive: true, force: true });
  await mkdir(path.dirname(bundle), { recursive: true });
  // -c clones on APFS (no extra disk space); -R keeps the frameworks' symlinks.
  execFileSync('cp', ['-cR', source, bundle]);
  await rm(path.join(bundle, 'Contents', 'Resources', 'electron.icns'), { force: true });
  await cp(ICNS, icon);
  // A separate id from the packaged app, so Launch Services keeps the two apart.
  await setPlist(path.join(bundle, 'Contents', 'Info.plist'), { CFBundleName: 'nullcode', CFBundleDisplayName: 'nullcode', CFBundleIdentifier: 'io.github.savvyer.nullcode.dev', CFBundleIconFile: 'nullcode.icns' });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' });
  console.log(`dev-app: ${path.relative(ROOT, bundle)}`);
  return executable;
}

if (import.meta.main) {
  await build();
  const result = spawnSync(await devElectron(), ['.', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
}
