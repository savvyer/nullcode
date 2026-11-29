/**
 * Release files made from an unpacked app (scripts/package.mjs), with the host's own tools and no
 * packaging dependency. Which files a platform gets is `RELEASE_EXTS` (src/shared/release.ts):
 * - macOS `.dmg` (`hdiutil`): the app and a link to /Applications.
 * - Windows `.exe` (Inno Setup 6's `ISCC`, preinstalled on GitHub's Windows runners): a per-user
 *   installer into `%LOCALAPPDATA%\Programs\nullcode`, no administrator rights, Start menu shortcut,
 *   uninstaller; installing over an older version updates it.
 * - Linux `.deb` (`dpkg-deb`) and `.rpm` (`rpmbuild`): the app in /opt/nullcode, `nullcode` on PATH,
 *   a menu entry and icon, and `chrome-sandbox` setuid root, which Chromium's sandbox needs where
 *   unprivileged user namespaces are restricted (Ubuntu 24.04); `.tar.gz` for other distributions.
 * A file whose tool is missing on this host is skipped with a warning, or fails the run in strict
 * mode (CI). Only Node built-ins and src/shared/release.ts are imported, so a Linux container with
 * Node can run this file on an unpacked app.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME as NAME, RELEASE_EXTS, releaseFileName, REPO_URL } from '../src/shared/release.ts';

/** Inno Setup AppId: identifies the installed app across versions; never change it. */
const WINDOWS_APP_ID = 'AE1DCCF0-D519-4B72-83D0-B9A66F0CACDD';

/** @typedef {{ version: string, description: string, author: string, license: string }} Manifest */

/**
 * Runs a host tool.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

/**
 * Size of a file or folder in bytes (symlinks not followed).
 * @param {string} p
 * @returns {Promise<number>}
 */
export async function sizeOf(p) {
  const info = await stat(p);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(p, { withFileTypes: true })) total += entry.isSymbolicLink() ? 0 : await sizeOf(path.join(p, entry.name));
  return total;
}

/**
 * A version's numeric part, for fields that take digits only (Windows version resources); a
 * prerelease suffix stays in the version strings.
 * @param {string} version
 */
export function numericVersion(version) {
  return version.replace(/[-+].*$/, '');
}

/**
 * Runs work in a fresh temporary folder under `parent`, removed afterwards.
 * @template T
 * @param {string} parent
 * @param {(dir: string) => Promise<T>} work
 * @returns {Promise<T>}
 */
async function inTempDir(parent, work) {
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, `${NAME}-`));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Whether a command is on PATH.
 * @param {string} command
 */
function hasTool(command) {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks the manifest fields that go into installer scripts, control files and the spec unescaped.
 * @param {Manifest} manifest
 */
function checkManifest(manifest) {
  for (const key of /** @type {const} */ (['version', 'description', 'author', 'license'])) {
    const value = manifest[key];
    if (/["%\r\n]/.test(value)) throw new Error(`package.json ${key} must not contain a double quote, % or a line break: ${JSON.stringify(value)}`);
  }
}

/**
 * Builds the macOS disk image.
 * @param {string} dir The unpacked package (holds nullcode.app).
 * @param {string} out The .dmg path.
 */
async function buildDmg(dir, out) {
  await inTempDir(os.tmpdir(), async (stage) => {
    // A copy-on-write clone on APFS: instant, and it keeps the bundle's symlinks, attributes and signature.
    run('cp', ['-Rc', path.join(dir, `${NAME}.app`), stage]);
    await symlink('/Applications', path.join(stage, 'Applications'));
    // hdiutil sometimes fails with "Resource busy" right after a copy (seen on CI runners).
    for (let attempt = 1; ; attempt++) {
      try {
        run('hdiutil', ['create', '-volname', NAME, '-srcfolder', stage, '-fs', 'HFS+', '-format', 'ULFO', '-ov', out]);
        return;
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
      }
    }
  });
}

/** Inno Setup's compiler: on PATH, else its default install folder; null when absent. */
function isccPath() {
  if (process.platform !== 'win32') return null;
  if (hasTool('iscc')) return 'iscc';
  const candidates = [process.env['ProgramFiles(x86)'], process.env['ProgramFiles']].flatMap((base) => (base ? [path.join(base, 'Inno Setup 6', 'ISCC.exe')] : []));
  return candidates.find((file) => existsSync(file)) ?? null;
}

/**
 * Builds the Windows installer.
 * @param {string} iscc
 * @param {string} dir The unpacked package (holds nullcode.exe).
 * @param {string} out The .exe path.
 * @param {Manifest} manifest
 * @param {string} icon icon.ico.
 */
async function buildWindowsInstaller(iscc, dir, out, manifest, icon) {
  // Inno Setup strings are not escaped (the manifest is checked in buildReleaseFiles).
  for (const value of [dir, out, icon]) {
    if (value.includes('"')) throw new Error(`a double quote in ${value}`);
  }
  const script = `; Generated by scripts/installers.mjs
[Setup]
AppId={{${WINDOWS_APP_ID}}
AppName=${NAME}
AppVersion=${manifest.version}
AppVerName=${NAME} ${manifest.version}
AppPublisher=${manifest.author}
AppPublisherURL=${REPO_URL}
AppSupportURL=${REPO_URL}/issues
AppUpdatesURL=${REPO_URL}/releases
VersionInfoVersion=${numericVersion(manifest.version)}
; Per-user: {autopf} is %LOCALAPPDATA%\\Programs, no administrator rights.
PrivilegesRequired=lowest
DefaultDirName={autopf}\\${NAME}
DisableProgramGroupPage=yes
DisableDirPage=auto
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=${path.dirname(out)}
OutputBaseFilename=${path.basename(out, '.exe')}
SetupIconFile=${icon}
UninstallDisplayIcon={app}\\${NAME}.exe
UninstallDisplayName=${NAME}
; One solid LZMA2 stream compressed in parallel blocks: minutes faster than one thread for a few percent of size.
Compression=lzma2
SolidCompression=yes
LZMANumBlockThreads=4
LZMAUseSeparateProcess=yes
WizardStyle=modern
; A running nullcode is closed before its files are replaced.
CloseApplications=yes
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; An update replaces the app folder whole, so files the new version dropped do not linger.
Type: filesandordirs; Name: "{app}\\resources\\app"

[Files]
Source: "${dir}\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\\${NAME}"; Filename: "{app}\\${NAME}.exe"
Name: "{autodesktop}\\${NAME}"; Filename: "{app}\\${NAME}.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\\${NAME}.exe"; Description: "{cm:LaunchProgram,${NAME}}"; Flags: nowait postinstall skipifsilent
`;
  await inTempDir(os.tmpdir(), async (stage) => {
    const file = path.join(stage, `${NAME}.iss`);
    // ISCC reads a BOM-marked file as UTF-8.
    await writeFile(file, `﻿${script}`);
    run(iscc, ['/Q', file]);
  });
}

/**
 * Debian and RPM names of each Electron Linux architecture, and of the libraries Electron loads
 * that a minimal desktop install may lack (electron-builder's list for the same Electron, plus
 * libgbm and ALSA; re-check on an Electron update). Ubuntu 24.04's `t64` packages provide the old
 * names, except ALSA: there apt satisfies a bare `libasound2` with an OSS stub
 * (liboss4-salsa-asound2) that lacks symbols Electron needs, so the real package comes first.
 */
const LINUX_ARCH = /** @type {const} */ ({ x64: { deb: 'amd64', rpm: 'x86_64' }, arm64: { deb: 'arm64', rpm: 'aarch64' } });
const LINUX_LIBS = [
  { deb: 'libgtk-3-0', rpm: 'gtk3' },
  { deb: 'libnotify4', rpm: 'libnotify' },
  { deb: 'libnss3', rpm: 'nss' },
  { deb: 'libxss1', rpm: 'libXScrnSaver' },
  { deb: 'libxtst6', rpm: 'libXtst' },
  { deb: 'xdg-utils', rpm: 'xdg-utils' },
  { deb: 'libatspi2.0-0', rpm: 'at-spi2-core' },
  { deb: 'libuuid1', rpm: 'libuuid' },
  { deb: 'libsecret-1-0', rpm: 'libsecret' },
  { deb: 'libgbm1', rpm: 'mesa-libgbm' },
  { deb: 'libasound2t64 | libasound2 (>= 1.0.17)', rpm: 'alsa-lib' },
];

/**
 * Lays out the installed file tree shared by the .deb and the .rpm: hard links to the unpacked
 * app (same filesystem, nothing copied) except chrome-sandbox, a real copy that becomes setuid.
 * @param {string} dir The unpacked package.
 * @param {string} root Empty folder that becomes `/`.
 * @param {Manifest} manifest
 * @param {string} iconPng 512×512 icon.
 */
async function linuxTree(dir, root, manifest, iconPng) {
  const app = path.join(root, 'opt', NAME);
  await mkdir(path.dirname(app), { recursive: true });
  run('cp', ['-al', dir, app]);
  const sandbox = path.join(app, 'chrome-sandbox');
  await rm(sandbox);
  await cp(path.join(dir, 'chrome-sandbox'), sandbox);
  await chmod(sandbox, 0o4755);
  await mkdir(path.join(root, 'usr', 'bin'), { recursive: true });
  await symlink(`/opt/${NAME}/${NAME}`, path.join(root, 'usr', 'bin', NAME));
  const icons = path.join(root, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  await mkdir(icons, { recursive: true });
  await cp(iconPng, path.join(icons, `${NAME}.png`));
  const applications = path.join(root, 'usr', 'share', 'applications');
  await mkdir(applications, { recursive: true });
  await writeFile(path.join(applications, `${NAME}.desktop`), `[Desktop Entry]
Type=Application
Name=${NAME}
Comment=${manifest.description}
Exec=/opt/${NAME}/${NAME} %U
Icon=${NAME}
Terminal=false
Categories=Development;
StartupWMClass=${NAME}
`);
}

/**
 * Builds the .deb from the tree (adds and removes its DEBIAN folder).
 * @param {string} root The tree.
 * @param {string} out The .deb path.
 * @param {'amd64' | 'arm64'} arch
 * @param {Manifest} manifest
 */
async function buildDeb(root, out, arch, manifest) {
  const control = path.join(root, 'DEBIAN');
  await mkdir(control);
  await writeFile(path.join(control, 'control'), `Package: ${NAME}
Version: ${manifest.version}
Architecture: ${arch}
Maintainer: ${manifest.author} <${REPO_URL}>
Installed-Size: ${Math.ceil(await sizeOf(path.join(root, 'opt')) / 1024)}
Depends: ${LINUX_LIBS.map((lib) => lib.deb).join(', ')}
Section: devel
Priority: optional
Homepage: ${REPO_URL}
Description: ${manifest.description}
`);
  // --root-owner-group: every file root:root in the package, so chrome-sandbox is setuid root.
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', root, out]);
  await rm(control, { recursive: true });
}

/**
 * Builds the .rpm from the tree, which it moves into its build root (buildReleaseFiles lays out a
 * new tree for any builder after it).
 * @param {string} root The tree.
 * @param {string} out The .rpm path.
 * @param {'x86_64' | 'aarch64'} arch
 * @param {Manifest} manifest
 * @param {string} work Scratch folder for rpmbuild.
 */
async function buildRpm(root, out, arch, manifest, work) {
  // RPM versions take no hyphen: a prerelease `1.0.0-rc.1` becomes `1.0.0~rc.1`, which sorts before 1.0.0.
  const version = manifest.version.replace('-', '~');
  const spec = `Name: ${NAME}
Version: ${version}
Release: 1
Summary: ${manifest.description}
License: ${manifest.license}
URL: ${REPO_URL}
Requires: ${LINUX_LIBS.map((lib) => lib.rpm).join(', ')}
# Prebuilt Electron and node_modules: no dependency scan, no post-install processing, no debug package.
AutoReqProv: no
%global debug_package %{nil}
%global __os_install_post %{nil}
%global _build_id_links none
# Multithreaded xz, not the distribution's default payload compression.
%global _binary_payload w6T.xzdio

%description
${manifest.description}

%install
mkdir -p %{buildroot}
mv "${root}/opt" "${root}/usr" %{buildroot}/

%files
# The tree's own modes (chrome-sandbox 4755), every file owned by root.
%defattr(-, root, root, -)
/opt/${NAME}
/usr/bin/${NAME}
/usr/share/applications/${NAME}.desktop
/usr/share/icons/hicolor/512x512/apps/${NAME}.png
`;
  const specFile = path.join(work, `${NAME}.spec`);
  await writeFile(specFile, spec);
  run('rpmbuild', ['-bb', '--target', `${arch}-linux`, '--define', `_topdir ${path.join(work, 'build')}`, '--define', `_rpmdir ${path.dirname(out)}`, '--define', `_rpmfilename ${path.basename(out)}`, specFile]);
}

/**
 * @typedef {object} ReleaseInput
 * @property {string} dir The unpacked package.
 * @property {string} distDir Where release files go (and the Linux tree is staged, on the same filesystem).
 * @property {string} platform Electron platform.
 * @property {string} arch Electron arch.
 * @property {Manifest} manifest
 * @property {string} iconDir resources/icon.
 * @property {(base: string, out: string) => void} tarGz Writes `<distDir>/<base>` (the unpacked package) as a .tar.gz.
 */

/**
 * Builds every release file of a platform (`RELEASE_EXTS`) that this host can build.
 * @param {ReleaseInput} input
 * @param {{ strict: boolean }} options strict: a file this host cannot build fails the run.
 * @returns {Promise<string[]>} The files built.
 */
export async function buildReleaseFiles(input, { strict }) {
  const { dir, distDir, platform, arch, manifest, iconDir } = input;
  checkManifest(manifest);
  /** @type {string[]} */
  const files = [];
  const out = (/** @type {string} */ ext) => path.join(distDir, releaseFileName(manifest.version, platform, arch, ext));
  const linuxArch = LINUX_ARCH[/** @type {keyof typeof LINUX_ARCH} */ (arch)];
  const linuxHost = process.platform === 'linux';
  /** The shared .deb/.rpm tree, laid out on first use and again after the .rpm consumed it. */
  let tree = '';
  let trees = 0;
  const ensureTree = async (/** @type {string} */ stage) => {
    if (tree) return tree;
    tree = path.join(stage, `root-${++trees}`);
    await mkdir(tree);
    await linuxTree(dir, tree, manifest, path.join(iconDir, 'icon.png'));
    return tree;
  };

  /** Per file type: why this host cannot build it (null when it can), and the builder. */
  /** @type {Record<string, { unavailable: () => string | null, build: (file: string, stage: string) => Promise<void> }>} */
  const builders = {
    dmg: {
      unavailable: () => (process.platform === 'darwin' ? null : 'macOS images are made on macOS only (hdiutil)'),
      build: (file) => buildDmg(dir, file),
    },
    exe: {
      unavailable: () => (isccPath() ? null : 'the installer is built on Windows with Inno Setup 6 (ISCC.exe) only'),
      build: (file) => buildWindowsInstaller(/** @type {string} */ (isccPath()), dir, file, manifest, path.join(iconDir, 'icon.ico')),
    },
    deb: {
      unavailable: () => (!linuxArch ? `no Debian architecture for ${arch}` : linuxHost && hasTool('dpkg-deb') ? null : 'it is built on Linux with dpkg-deb only'),
      build: async (file, stage) => buildDeb(await ensureTree(stage), file, linuxArch.deb, manifest),
    },
    rpm: {
      unavailable: () => (!linuxArch ? `no RPM architecture for ${arch}` : linuxHost && hasTool('rpmbuild') ? null : 'it is built on Linux with rpmbuild only'),
      build: async (file, stage) => {
        await buildRpm(await ensureTree(stage), file, linuxArch.rpm, manifest, stage);
        tree = '';
      },
    },
    'tar.gz': {
      unavailable: () => null,
      build: async (file) => input.tarGz(path.basename(dir), file),
    },
  };

  // Staged in distDir so the Linux tree can hard-link the unpacked app.
  const stageParent = path.join(distDir, 'stage-release');
  await inTempDir(stageParent, async (stage) => {
    for (const ext of RELEASE_EXTS[platform] ?? []) {
      const builder = builders[ext];
      if (!builder) throw new Error(`no builder for .${ext}`);
      const reason = builder.unavailable();
      if (reason) {
        if (strict) throw new Error(`cannot build the .${ext}: ${reason}`);
        console.warn(`package: skipping the .${ext}: ${reason}`);
        continue;
      }
      const file = out(ext);
      await builder.build(file, stage);
      files.push(file);
    }
  });
  await rm(stageParent, { recursive: true, force: true });
  return files;
}
