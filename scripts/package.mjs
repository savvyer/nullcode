#!/usr/bin/env node
/**
 * Packages nullcode into a runnable app per target, without a packaging dependency: the release
 * zip of the same Electron version (verified against node_modules/electron/checksums.json),
 * renamed as Electron's docs describe for rebranding, plus the app folder and the bundled tools.
 *
 * Layout of every package (`<resources>` = nullcode.app/Contents/Resources on macOS, else
 * `resources/` next to the executable):
 * - `<resources>/app/`: package.json (name, version, main), out/ (build output) and node_modules/
 *   (production dependencies only: pi and its dependencies, installed from the lockfile with the
 *   AWS overrides, flat `nodeLinker: hoisted` so there are no symlinks). A plain folder, not
 *   asar: pi runs from these files as a child process (`ELECTRON_RUN_AS_NODE=1`) and loads its
 *   extensions with jiti, so nothing needs unpacking.
 * - `<resources>/bin/<platform>-<arch>/`: fd and rg (scripts/fetch-tools.mjs, fetched if missing).
 *
 * Output in dist/: `nullcode-<version>-<target>/` (the unpacked app) and the release files of
 * scripts/installers.mjs that this host can build: macOS `.dmg` (on macOS; the bundle is first
 * signed ad-hoc with `codesign --sign -`, since arm64 macOS runs no unsigned code and the bundle
 * changes invalidate Electron's signature; not notarized), or with the identity named by
 * `NULLCODE_SIGN_IDENTITY` (e.g. a self-signed "nullcode dev" code signing certificate): a stable
 * identity keeps the Keychain's "Always Allow" for the app's safe storage key across rebuilds,
 * while an ad-hoc signature changes with every build; Windows installer `.exe` (on Windows with
 * Inno Setup 6); Linux `.tar.gz` (anywhere), `.deb` and `.rpm` (on Linux with dpkg-deb, rpmbuild).
 *
 * Usage: node scripts/package.mjs [--target <platform-arch>]... [--all]
 * Without --target it packages the running machine's target. Host tools used: `ditto` and
 * `codesign`, `hdiutil` (macOS), `unzip`, `tar` (Linux, macOS), `tar` (Windows 10+), `ISCC`
 * (Windows), `dpkg-deb`, `rpmbuild` (Linux).
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/shared/errors.ts';
import { build, ICON_DIR, ROOT } from './build.mjs';
import { BIN_ROOT, downloadVerified, fetchTarget, sha256Hex } from './fetch-tools.mjs';
import { buildDeb, buildDmg, buildRpm, buildWindowsInstaller, canBuildWindowsInstaller, hasTool, releaseFileName } from './installers.mjs';

/** Supported targets (Electron release platform-arch) and their release files (scripts/installers.mjs). */
export const TARGETS = /** @type {const} */ ({
  'darwin-arm64': { files: ['dmg'] },
  'linux-x64': { files: ['tar.gz', 'deb', 'rpm'] },
  'linux-arm64': { files: ['tar.gz', 'deb', 'rpm'] },
  'win32-x64': { files: ['exe'] },
});
const NAME = 'nullcode';
const BUNDLE_ID = 'io.github.savvyer.nullcode';
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'stage');
const CACHE = path.join(DIST, 'cache');
const DOWNLOAD_TIMEOUT_MS = 600_000;
/** Packages that the AWS overrides in pnpm-workspace.yaml must keep out of the app. */
const FORBIDDEN = /^@(aws-sdk|smithy)$/;

/** Windows' own bsdtar (it reads and writes zip); Git Bash puts GNU tar first on PATH, which does not. */
const WINDOWS_TAR = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');

/**
 * Electron's resource editor, which rewrites the version strings and icon of nullcode.exe (Electron
 * ships them as "Electron" / GitHub). It runs on Windows only, so win32 packages built elsewhere keep
 * Electron's. The release publishes no checksums: the SHA256 was pinned from the first CI download
 * (2026-11-28, trust on first use).
 */
const RCEDIT = {
  url: 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe',
  sha256: '3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a',
};

/**
 * Runs a host tool.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

/** @returns {Promise<{ version: string, name: string, productName: string, description: string, license: string, author: string }>} */
async function appManifest() {
  return JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
}

/** @returns {Promise<string>} The installed Electron version. */
export async function electronVersion() {
  return JSON.parse(await readFile(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
}

/**
 * Returns a verified copy of a download: `dist/cache/<name>`, else the first matching `elsewhere`
 * file, else a fresh download into `dist/cache/`.
 * @param {string} name
 * @param {string} url
 * @param {string} sha256
 * @param {string[]} [elsewhere] Other caches' copies, checked after dist/cache/.
 * @returns {Promise<string>}
 */
async function cachedDownload(name, url, sha256, elsewhere = []) {
  const cached = path.join(CACHE, name);
  for (const file of [cached, ...elsewhere]) {
    if (existsSync(file) && sha256Hex(await readFile(file)) === sha256) return file;
  }
  console.log(`package: downloading ${url}`);
  const data = await downloadVerified(url, sha256, DOWNLOAD_TIMEOUT_MS);
  await mkdir(CACHE, { recursive: true });
  await writeFile(cached, data);
  return cached;
}

/**
 * Builds the app folder shared by every target: out/, a minimal package.json, production node_modules.
 * @returns {Promise<string>} The folder.
 */
async function stageApp() {
  const manifest = await appManifest();
  const app = path.join(STAGE, 'app');
  const deps = path.join(STAGE, 'deps');
  await rm(STAGE, { recursive: true, force: true });
  await mkdir(deps, { recursive: true });
  await build({ outDir: path.join(app, 'out') });
  const { name, productName, version, description, license, author } = manifest;
  await writeFile(path.join(app, 'package.json'), `${JSON.stringify({ name, productName, version, description, license, author, type: 'module', main: 'out/main/index.js' }, null, 2)}\n`);
  await cp(path.join(ROOT, 'LICENSE'), path.join(app, 'LICENSE'));

  // The same manifest, lockfile and pnpm settings (overrides, release-age gate) as the checkout;
  // only the linker differs, so the install is the lockfile's production subset without symlinks.
  for (const file of ['package.json', 'pnpm-lock.yaml']) await cp(path.join(ROOT, file), path.join(deps, file));
  const workspace = await readFile(path.join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
  await writeFile(path.join(deps, 'pnpm-workspace.yaml'), `${workspace}\n# scripts/package.mjs: flat node_modules for the packaged app.\nnodeLinker: hoisted\n`);
  const install = ['install', '--prod', '--frozen-lockfile', '--ignore-scripts'];
  // pnpm is a .cmd shim on Windows, which only starts through a shell (the arguments are fixed flags).
  const pnpm = (/** @type {string[]} */ args) => execFileSync('pnpm', args, { cwd: deps, stdio: 'inherit', shell: process.platform === 'win32' });
  try {
    pnpm([...install, '--offline']);
  } catch {
    // The store lacks a package (fresh machine): the same frozen install, allowed to download.
    pnpm(install);
  }
  await rename(path.join(deps, 'node_modules'), path.join(app, 'node_modules'));
  await prune(path.join(app, 'node_modules'));
  const modules = path.join(app, 'node_modules');
  for (const scope of await readdir(modules)) {
    if (FORBIDDEN.test(scope)) throw new Error(`node_modules/${scope} is in the app: the AWS overrides were not applied`);
  }
  if (!existsSync(path.join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'rpc-entry.js'))) throw new Error('pi rpc-entry.js is missing from the app');
  if (existsSync(path.join(modules, 'electron'))) throw new Error('electron (a dev dependency) is in the app');
  return app;
}

/**
 * Removes what the app never loads: pnpm bookkeeping, bin links, source maps and type declarations.
 * @param {string} dir node_modules.
 */
async function prune(dir) {
  for (const extra of ['.bin', '.pnpm', '.modules.yaml', '.package-lock.json']) await rm(path.join(dir, extra), { recursive: true, force: true });
  /** @param {string} at */
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.bin') await rm(full, { recursive: true, force: true });
        else await walk(full);
      } else if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(entry.name)) {
        await rm(full, { force: true });
      }
    }
  };
  await walk(dir);
}

/**
 * Finds or downloads the Electron release zip of a target and checks its SHA256.
 * @param {string} version Electron version.
 * @param {string} target `<platform>-<arch>`.
 * @returns {Promise<string>} Path of the verified zip.
 */
async function electronZip(version, target) {
  const name = `electron-v${version}-${target}.zip`;
  const checksums = JSON.parse(await readFile(path.join(ROOT, 'node_modules', 'electron', 'checksums.json'), 'utf8'));
  const expected = checksums[name];
  if (!expected) throw new Error(`node_modules/electron/checksums.json has no ${name}`);
  // @electron/get's cache from the first `electron` run (one subdirectory per download URL).
  const home = os.homedir();
  const shared = process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'electron')
    : process.platform === 'win32' ? path.join(process.env['LOCALAPPDATA'] ?? home, 'electron', 'Cache')
    : path.join(process.env['XDG_CACHE_HOME'] ?? path.join(home, '.cache'), 'electron');
  const candidates = existsSync(shared) ? (await readdir(shared)).map((sub) => path.join(shared, sub, name)) : [];
  return cachedDownload(name, `https://github.com/electron/electron/releases/download/v${version}/${name}`, expected, candidates);
}

/**
 * Extracts a zip with the host's tools (they keep the symlinks of the macOS frameworks).
 * @param {string} zip
 * @param {string} dir
 */
function unzip(zip, dir) {
  if (process.platform === 'darwin') run('ditto', ['-x', '-k', zip, dir]);
  else if (process.platform === 'win32') run(WINDOWS_TAR, ['-xf', zip, '-C', dir]);
  else run('unzip', ['-q', zip, '-d', dir]);
}

/**
 * Sets string keys of an Info.plist, adding missing ones to the top-level dict.
 * @param {string} file
 * @param {Record<string, string>} values
 */
async function setPlist(file, values) {
  let text = await readFile(file, 'utf8');
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    if (pattern.test(text)) text = text.replace(pattern, `$1${value}$2`);
    else {
      const end = text.lastIndexOf('</dict>');
      text = `${text.slice(0, end)}\t<key>${key}</key>\n\t<string>${value}</string>\n${text.slice(end)}`;
    }
  }
  await writeFile(file, text);
}

/**
 * Gives an Electron.app bundle nullcode's icon and display name (shared by the package and the
 * checkout runs of scripts/dev-app.mjs).
 * @param {string} contents The bundle's Contents folder.
 * @param {Record<string, string>} plist Further Info.plist keys (the bundle id at least).
 */
export async function brandMacBundle(contents, plist) {
  await rm(path.join(contents, 'Resources', 'electron.icns'), { force: true });
  await cp(path.join(ICON_DIR, 'icon.icns'), path.join(contents, 'Resources', `${NAME}.icns`));
  await setPlist(path.join(contents, 'Info.plist'), { CFBundleName: NAME, CFBundleDisplayName: NAME, CFBundleIconFile: `${NAME}.icns`, ...plist });
}

/**
 * Renames Electron.app, its executable and its helper apps and swaps in the icon (Electron's rebranding steps).
 * @param {string} dir Extracted release.
 * @param {string} version The app's version (Finder shows it; the release says Electron's).
 * @returns {Promise<string>} The resources folder.
 */
async function rebrandMac(dir, version) {
  const appDir = path.join(dir, `${NAME}.app`);
  await rename(path.join(dir, 'Electron.app'), appDir);
  const contents = path.join(appDir, 'Contents');
  await rename(path.join(contents, 'MacOS', 'Electron'), path.join(contents, 'MacOS', NAME));
  await brandMacBundle(contents, { CFBundleExecutable: NAME, CFBundleIdentifier: BUNDLE_ID, CFBundleShortVersionString: version, CFBundleVersion: version });
  const frameworks = path.join(contents, 'Frameworks');
  for (const entry of await readdir(frameworks)) {
    const match = /^Electron Helper( \((\w+)\))?\.app$/.exec(entry);
    if (!match) continue;
    const suffix = match[1] ?? '';
    const helperName = `${NAME} Helper${suffix}`;
    const helperDir = path.join(frameworks, `${helperName}.app`);
    await rename(path.join(frameworks, entry), helperDir);
    await rename(path.join(helperDir, 'Contents', 'MacOS', `Electron Helper${suffix}`), path.join(helperDir, 'Contents', 'MacOS', helperName));
    const id = `${BUNDLE_ID}.helper${match[2] ? `.${match[2].toLowerCase()}` : ''}`;
    await setPlist(path.join(helperDir, 'Contents', 'Info.plist'), { CFBundleExecutable: helperName, CFBundleName: helperName, CFBundleDisplayName: helperName, CFBundleIdentifier: id });
  }
  return path.join(contents, 'Resources');
}

/**
 * Gives nullcode.exe the app's icon and version strings (Windows hosts only; elsewhere a warning).
 * @param {string} exe
 * @param {{ version: string, productName: string, author: string }} manifest
 */
async function rebrandWindowsExe(exe, { version, productName, author }) {
  if (process.platform !== 'win32') {
    console.warn('package: the .exe icon and version strings are set on Windows only (rcedit); this one keeps Electron\'s');
    return;
  }
  const rcedit = await cachedDownload('rcedit-v2.0.0-x64.exe', RCEDIT.url, RCEDIT.sha256);
  const copyright = /^Copyright .*$/m.exec(await readFile(path.join(ROOT, 'LICENSE'), 'utf8'));
  if (!copyright) throw new Error('LICENSE has no Copyright line for the .exe');
  const strings = {
    ProductName: productName,
    FileDescription: productName,
    ProductVersion: version,
    InternalName: NAME,
    OriginalFilename: `${NAME}.exe`,
    CompanyName: author,
    LegalCopyright: copyright[0],
  };
  // The numeric version fields take digits only: a prerelease suffix stays in the ProductVersion string.
  const numeric = version.replace(/[-+].*$/, '');
  run(rcedit, [
    exe,
    '--set-icon', path.join(ICON_DIR, 'icon.ico'),
    '--set-file-version', numeric,
    '--set-product-version', numeric,
    ...Object.entries(strings).flatMap(([key, value]) => ['--set-version-string', key, value]),
  ]);
}

/**
 * Packages one target.
 * @param {string} target
 * @param {string} app Staged app folder.
 * @returns {Promise<{ dir: string, files: string[] }>} The unpacked app and the release files built here.
 */
export async function packageTarget(target, app) {
  if (!(target in TARGETS)) throw new Error(`unsupported target ${target}; known: ${Object.keys(TARGETS).join(', ')}`);
  const manifest = await appManifest();
  const { version } = manifest;
  const zip = await electronZip(await electronVersion(), target);
  const base = `${NAME}-${version}-${target}`;
  const dir = path.join(DIST, base);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  unzip(zip, dir);
  const [platform] = target.split('-');
  let resources;
  if (platform === 'darwin') resources = await rebrandMac(dir, version);
  else {
    const exe = platform === 'win32' ? '.exe' : '';
    await rename(path.join(dir, `electron${exe}`), path.join(dir, `${NAME}${exe}`));
    if (platform === 'win32') await rebrandWindowsExe(path.join(dir, `${NAME}.exe`), manifest);
    resources = path.join(dir, 'resources');
  }
  await rm(path.join(resources, 'default_app.asar'), { force: true });
  await cp(app, path.join(resources, 'app'), { recursive: true, verbatimSymlinks: true });
  await fetchTarget(target);
  await cp(path.join(BIN_ROOT, target), path.join(resources, 'bin', target), { recursive: true, filter: (src) => path.basename(src) !== '.tools.json' });

  /** @type {string[]} */
  const files = [];
  /** @param {string} what @param {string} why */
  const skip = (what, why) => console.warn(`package: skipping ${what}: ${why}`);
  const [, arch] = target.split('-');
  if (platform === 'darwin') {
    if (process.platform === 'darwin') {
      run('codesign', ['--force', '--deep', '--sign', process.env['NULLCODE_SIGN_IDENTITY'] || '-', path.join(dir, `${NAME}.app`)]);
      const dmg = path.join(DIST, releaseFileName(version, target, 'dmg'));
      await buildDmg(dir, dmg);
      files.push(dmg);
    } else skip('the .dmg', 'macOS packages are signed and imaged on macOS only (codesign, hdiutil)');
  } else if (platform === 'win32') {
    if (canBuildWindowsInstaller()) {
      const exe = path.join(DIST, releaseFileName(version, target, 'exe'));
      await buildWindowsInstaller(dir, exe, manifest, path.join(ICON_DIR, 'icon.ico'));
      files.push(exe);
    } else skip('the installer', 'it is built on Windows with Inno Setup 6 (ISCC.exe) only');
  } else {
    const tarGz = path.join(DIST, releaseFileName(version, target, 'tar.gz'));
    await rm(tarGz, { force: true });
    // Owner root in the headers (not the builder's user name); no AppleDouble files from macOS tar.
    const owner = process.platform === 'linux' ? ['--owner=0', '--group=0', '--numeric-owner'] : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
    run(process.platform === 'win32' ? WINDOWS_TAR : 'tar', [...owner, '-czf', tarGz, '-C', DIST, base], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    files.push(tarGz);
    // Both need a Linux host: the tree keeps Unix modes (setuid chrome-sandbox) and symlinks.
    const icon = path.join(ICON_DIR, 'icon.png');
    if (process.platform === 'linux' && hasTool('dpkg-deb')) {
      const deb = path.join(DIST, releaseFileName(version, target, 'deb'));
      await buildDeb(dir, deb, arch ?? '', manifest, icon);
      files.push(deb);
    } else skip('the .deb', 'it is built on Linux with dpkg-deb only');
    if (process.platform === 'linux' && hasTool('rpmbuild')) {
      const rpm = path.join(DIST, releaseFileName(version, target, 'rpm'));
      await buildRpm(dir, rpm, arch ?? '', manifest, icon);
      files.push(rpm);
    } else skip('the .rpm', 'it is built on Linux with rpmbuild only');
  }
  return { dir, files };
}

/**
 * Size of a file or folder in bytes.
 * @param {string} p
 * @returns {Promise<number>}
 */
async function sizeOf(p) {
  const info = await stat(p);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(p, { withFileTypes: true })) total += entry.isSymbolicLink() ? 0 : await sizeOf(path.join(p, entry.name));
  return total;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { target: { type: 'string', multiple: true }, all: { type: 'boolean' } } });
  const wanted = values.all ? Object.keys(TARGETS) : (values.target ?? [`${process.platform}-${process.arch}`]);
  try {
    const app = await stageApp();
    console.log(`package: app folder ${(await sizeOf(app) / 1048576).toFixed(0)} MB (out/ + production node_modules)`);
    for (const target of wanted) {
      const { dir, files } = await packageTarget(target, app);
      const sizes = await Promise.all(files.map(async (file) => `, ${path.relative(ROOT, file)} ${(await sizeOf(file) / 1048576).toFixed(0)} MB`));
      console.log(`package: ${target} → ${path.relative(ROOT, dir)} ${(await sizeOf(dir) / 1048576).toFixed(0)} MB${sizes.join('')}`);
    }
  } catch (error) {
    console.error(`package: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
