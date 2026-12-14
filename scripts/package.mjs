#!/usr/bin/env node
/**
 * Packages without a packaging dependency: the release zip of the same Electron version, renamed
 * as Electron's docs describe for rebranding, plus the app as `resources/app.asar`, the bundled
 * tools next to it, and Electron's fuses set (`FUSES`).
 *
 * The app holds the build output and only the files of pi's packages that pi's bundle loads at
 * runtime (`PI_RUNTIME`). Nothing is unpacked: pi runs from the archive in a utility process, its
 * extensions and workers load from it, and no executable lives inside it.
 *
 * `--test` packages a test build (scripts/build.mjs `test`) into dist/test/ instead: the same
 * package, fuses and signature, whose main process adds the smoke and e2e modes. CI checks that one
 * and publishes the release build, which holds no check code.
 *
 * On macOS the bundle is signed ad-hoc (`codesign --sign -`), since arm64 macOS runs no unsigned
 * code and the bundle changes invalidate Electron's signature; not notarized. With
 * `NULLCODE_SIGN_IDENTITY` (e.g. a self-signed "nullcode dev" code signing certificate) it is
 * signed with that identity: a stable identity keeps the Keychain's "Always Allow" for the app's
 * safe storage key across rebuilds, while an ad-hoc signature changes with every build.
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/shared/errors.ts';
import { APP_NAME } from '../src/shared/release.ts';
import { build, ICON_DIR, ROOT } from './build.mjs';
import { BIN_ROOT, currentTarget, downloadVerified, fetchTarget, sha256Hex } from './fetch-tools.mjs';
import { buildReleaseFiles, numericVersion, run, sizeOf } from './installers.mjs';
import { writeAsar } from './asar.mjs';
import { fuseBinary, setFuses } from './fuses.mjs';
import { findPackageFile } from '../src/main/paths.ts';

export const TARGETS = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64'];
const NAME = APP_NAME;
const BUNDLE_ID = 'io.github.savvyer.nullcode';
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'stage');
const CACHE = path.join(DIST, 'cache');
const DOWNLOAD_TIMEOUT_MS = 600_000;

/**
 * What the app loads from pi's packages, checked on pi 1.10.0: its self-contained bundle, the model
 * data the catalog reads (src/main/backend.ts), and the modules the bundle loads from outside
 * itself: jiti (extensions), quickjs-wasi's wasm (codemode), photon (image resizing). The bundle's
 * other outside imports are optional (Bedrock, WebSocket speedups). `null` copies the whole package.
 * @type {Array<[pkg: string, paths: string[] | null]>}
 */
const PI_RUNTIME = [
  ['@earendil-works/pi-coding-agent', ['package.json', 'dist/bundle']],
  ['@earendil-works/pi-ai', ['package.json', 'dist/providers/data']],
  ['jiti', null],
  ['quickjs-wasi', null],
  ['@silvia-odwyer/photon-node', null],
];

/**
 * Electron's fuses (scripts/fuses.mjs). pi runs as a utility process, which needs no RunAsNode.
 * Asar integrity is checked on macOS only: Windows needs the hash as an exe resource that rcedit
 * cannot write, and Linux has no check.
 * @param {string} platform
 */
function fusesFor(platform) {
  return {
    RunAsNode: false,
    EnableCookieEncryption: true,
    EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: false,
    EnableEmbeddedAsarIntegrityValidation: platform === 'darwin',
    OnlyLoadAppFromAsar: true,
    GrantFileProtocolExtraPrivileges: false,
  };
}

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

/** @returns {Promise<{ version: string, name: string, productName: string, description: string, license: string, author: string }>} */
async function appManifest() {
  return JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
}

/** @returns {Promise<string>} */
export async function electronVersion() {
  return JSON.parse(await readFile(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
}

/**
 * @param {string} name
 * @param {string} url
 * @param {string} sha256
 * @param {string[]} [elsewhere]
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
 * @param {{ test: boolean }} options
 * @returns {Promise<string>}
 */
async function stageApp({ test }) {
  const manifest = await appManifest();
  const app = path.join(STAGE, 'app');
  await rm(STAGE, { recursive: true, force: true });
  await build({ outDir: path.join(app, 'out'), sourcemap: false, test });
  const { name, productName, version, description, license, author } = manifest;
  await writeFile(path.join(app, 'package.json'), `${JSON.stringify({ name, productName, version, description, license, author, type: 'module', main: 'out/main/index.js' }, null, 2)}\n`);
  await cp(path.join(ROOT, 'LICENSE'), path.join(app, 'LICENSE'));

  const modules = path.join(app, 'node_modules');
  const piDir = await realpath(path.join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent'));
  for (const [pkg, paths] of PI_RUNTIME) {
    // pi's dependencies, as pi itself resolves them (pnpm keeps them next to it).
    const manifestFile = findPackageFile(piDir, pkg, 'package.json');
    if (!manifestFile) throw new Error(`${pkg} is not installed next to pi`);
    const from = path.dirname(manifestFile);
    const to = path.join(modules, ...pkg.split('/'));
    for (const part of paths ?? ['.']) await cp(path.join(from, part), path.join(to, part), { recursive: true, dereference: true });
  }
  await prune(modules);
  if (!existsSync(path.join(modules, '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'rpc-entry.js'))) throw new Error('pi rpc-entry.js is missing from the app');
  return app;
}

/**
 * Removes what the app never loads.
 * @param {string} dir
 */
async function prune(dir) {
  /** @param {string} at */
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.bin') await rm(full, { recursive: true, force: true });
        else await walk(full);
      } else if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(entry.name)) {
        await rm(full, { force: true });
      }
    }
  };
  await walk(dir);
}

/**
 * @param {string} version Electron version.
 * @param {string} target
 * @returns {Promise<string>}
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
 * Puts the app.asar header hash where Electron reads it on macOS (shell/common/asar/archive_mac.mm),
 * in place of the release's entry for default_app.asar.
 * @param {string} file Info.plist.
 * @param {string} hash Hex SHA-256 (scripts/asar.mjs).
 */
async function setAsarIntegrity(file, hash) {
  const entry = `<key>ElectronAsarIntegrity</key>
\t<dict>
\t\t<key>Resources/app.asar</key>
\t\t<dict>
\t\t\t<key>algorithm</key>
\t\t\t<string>SHA256</string>
\t\t\t<key>hash</key>
\t\t\t<string>${hash}</string>
\t\t</dict>
\t</dict>`;
  const text = await readFile(file, 'utf8');
  const pattern = /<key>ElectronAsarIntegrity<\/key>\s*<dict>\s*<key>[^<]*<\/key>\s*<dict>[\s\S]*?<\/dict>\s*<\/dict>/;
  if (!pattern.test(text)) throw new Error(`${file} has no ElectronAsarIntegrity entry to replace`);
  await writeFile(file, text.replace(pattern, entry));
}

/**
 * @param {string} contents
 * @param {Record<string, string>} plist Further Info.plist keys (the bundle id at least).
 */
export async function brandMacBundle(contents, plist) {
  await rm(path.join(contents, 'Resources', 'electron.icns'), { force: true });
  await cp(path.join(ICON_DIR, 'icon.icns'), path.join(contents, 'Resources', `${NAME}.icns`));
  await setPlist(path.join(contents, 'Info.plist'), { CFBundleName: NAME, CFBundleDisplayName: NAME, CFBundleIconFile: `${NAME}.icns`, ...plist });
}

/**
 * @param {string} dir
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
  const numeric = numericVersion(version);
  run(rcedit, [
    exe,
    '--set-icon', path.join(ICON_DIR, 'icon.ico'),
    '--set-file-version', numeric,
    '--set-product-version', numeric,
    ...Object.entries(strings).flatMap(([key, value]) => ['--set-version-string', key, value]),
  ]);
}

/**
 * @param {string} target
 * @param {string} app
 * @param {{ strict: boolean, dist?: string }} options `dist`: where the package and its release files go.
 * @returns {Promise<{ dir: string, files: string[] }>}
 */
export async function packageTarget(target, app, { strict, dist = DIST }) {
  if (!TARGETS.includes(target)) throw new Error(`unsupported target ${target}; known: ${TARGETS.join(', ')}`);
  const manifest = await appManifest();
  const { version } = manifest;
  const zip = await electronZip(await electronVersion(), target);
  const base = `${NAME}-${version}-${target}`;
  const dir = path.join(dist, base);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  unzip(zip, dir);
  const [platform = '', arch = ''] = target.split('-');
  let resources;
  if (platform === 'darwin') resources = await rebrandMac(dir, version);
  else {
    const exe = platform === 'win32' ? '.exe' : '';
    await rename(path.join(dir, `electron${exe}`), path.join(dir, `${NAME}${exe}`));
    if (platform === 'win32') await rebrandWindowsExe(path.join(dir, `${NAME}.exe`), manifest);
    resources = path.join(dir, 'resources');
  }
  await rm(path.join(resources, 'default_app.asar'), { force: true });
  const { headerHash } = await writeAsar(app, path.join(resources, 'app.asar'));
  if (platform === 'darwin') {
    await setAsarIntegrity(path.join(dir, `${NAME}.app`, 'Contents', 'Info.plist'), headerHash);
  }
  const executable = platform === 'darwin'
    ? path.join(dir, `${NAME}.app`, 'Contents', 'MacOS', NAME)
    : path.join(dir, `${NAME}${platform === 'win32' ? '.exe' : ''}`);
  await setFuses(fuseBinary(executable, platform), fusesFor(platform));
  await fetchTarget(target);
  await cp(path.join(BIN_ROOT, target), path.join(resources, 'bin', target), { recursive: true, filter: (src) => path.basename(src) !== '.tools.json' });

  if (platform === 'darwin' && process.platform === 'darwin') {
    run('codesign', ['--force', '--deep', '--sign', process.env['NULLCODE_SIGN_IDENTITY'] || '-', path.join(dir, `${NAME}.app`)]);
  }
  const files = await buildReleaseFiles({
    dir,
    distDir: dist,
    platform,
    arch,
    manifest,
    iconDir: ICON_DIR,
    // Owner root in the headers (not the builder's user name); no AppleDouble files from macOS tar.
    tarGz: (folder, out) => {
      const owner = process.platform === 'linux' ? ['--owner=0', '--group=0', '--numeric-owner'] : ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root'];
      run(process.platform === 'win32' ? WINDOWS_TAR : 'tar', [...owner, '-czf', out, '-C', dist, folder], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    },
  }, { strict });
  return { dir, files };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { target: { type: 'string', multiple: true }, all: { type: 'boolean' }, strict: { type: 'boolean' }, test: { type: 'boolean' } } });
  const wanted = values.all ? TARGETS : (values.target ?? [currentTarget()]);
  const test = values.test === true;
  try {
    const app = await stageApp({ test });
    console.log(`package: app ${(await sizeOf(app) / 1048576).toFixed(1)} MB (out/ + pi's runtime files)`);
    for (const target of wanted) {
      const { dir, files } = await packageTarget(target, app, { strict: values.strict === true, dist: test ? path.join(DIST, 'test') : DIST });
      const sizes = await Promise.all(files.map(async (file) => `, ${path.relative(ROOT, file)} ${(await sizeOf(file) / 1048576).toFixed(0)} MB`));
      console.log(`package: ${target} → ${path.relative(ROOT, dir)} ${(await sizeOf(dir) / 1048576).toFixed(0)} MB${sizes.join('')}`);
    }
  } catch (error) {
    console.error(`package: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
