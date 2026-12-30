/**
 * The release files per platform, `nullcode-<version>-<os>-<arch>.<ext>`. scripts/installers.mjs builds exactly these and
 * the update check (src/main/updates.ts) looks them up, so both read this one list.
 */

export const APP_NAME = 'nullcode';
export const RELEASES_REPO = 'savvyer/nullcode';
export const REPO_URL = `https://github.com/${RELEASES_REPO}`;

/** Release names of Electron's platforms (`darwin` and `win32` read badly in a file name). */
const RELEASE_OS: Readonly<Record<string, string>> = { darwin: 'mac', win32: 'win', linux: 'linux' };

/** What the app updates itself from on macOS: Squirrel takes no .dmg. Never suggested to the user. */
export const UPDATE_ONLY_EXT = 'zip';

/** Release file types per platform, the one to suggest first. */
export const RELEASE_EXTS: Readonly<Record<string, readonly string[]>> = { darwin: ['dmg', UPDATE_ONLY_EXT], win32: ['exe'], linux: ['deb', 'rpm', 'tar.gz'] };

export function releaseFileName(version: string, platform: string, arch: string, ext: string): string {
  return `${APP_NAME}-${version}-${RELEASE_OS[platform] ?? platform}-${arch}.${ext}`;
}
