/**
 * What a nullcode release is: the app's name, its GitHub repository, and the release files per
 * platform, `nullcode-<version>-<os>-<arch>.<ext>`. scripts/installers.mjs builds exactly these and
 * the update check (src/main/updates.ts) looks them up, so both read this one list.
 */

export const APP_NAME = 'nullcode';
/** GitHub repository whose releases carry the packages (.github/workflows/build.yml). */
export const RELEASES_REPO = 'savvyer/nullcode';
export const REPO_URL = `https://github.com/${RELEASES_REPO}`;

/** Release names of Electron's platforms (`darwin` and `win32` read badly in a file name). */
const RELEASE_OS: Readonly<Record<string, string>> = { darwin: 'mac', win32: 'win', linux: 'linux' };

/** Release file types per platform, the one to suggest first. */
export const RELEASE_EXTS: Readonly<Record<string, readonly string[]>> = { darwin: ['dmg'], win32: ['exe'], linux: ['deb', 'rpm', 'tar.gz'] };

/**
 * File name of a release file.
 * @param version The app's version.
 * @param platform Node's `process.platform`.
 * @param arch Node's `process.arch`.
 * @param ext One of `RELEASE_EXTS[platform]`.
 */
export function releaseFileName(version: string, platform: string, arch: string, ext: string): string {
  return `${APP_NAME}-${version}-${RELEASE_OS[platform] ?? platform}-${arch}.${ext}`;
}
