/**
 * The release files per platform, `nullcode-<version>-<os>-<arch>.<ext>`. scripts/installers.mjs builds exactly these and
 * the update check (src/main/updates.ts) looks them up, so both read this one list.
 */

export const APP_NAME = 'nullcode';
export const RELEASES_REPO = 'savvyer/nullcode';
export const REPO_URL = `https://github.com/${RELEASES_REPO}`;

/** Release names of Electron's platforms (`darwin` and `win32` read badly in a file name). */
const RELEASE_OS: Readonly<Record<string, string>> = { darwin: 'mac', win32: 'win', linux: 'linux' };

/** Where the .deb and the .rpm put the app. */
export const LINUX_APP_DIR = `/opt/${APP_NAME}`;

/** The files a user installs by hand, per platform, the one to suggest first. */
export const MANUAL_EXTS: Readonly<Record<string, readonly string[]>> = { darwin: ['dmg'], win32: ['exe'], linux: ['deb', 'rpm', 'tar.gz'] };

/** Every release file type; macOS has a .zip too, because Squirrel updates the app from no .dmg. */
export const RELEASE_EXTS: Readonly<Record<string, readonly string[]>> = { ...MANUAL_EXTS, darwin: ['dmg', 'zip'] };

export function releaseFileName(version: string, platform: string, arch: string, ext: string): string {
  return `${APP_NAME}-${version}-${RELEASE_OS[platform] ?? platform}-${arch}.${ext}`;
}
