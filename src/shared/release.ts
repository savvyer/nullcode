/**
 * Names of the release files on GitHub (scripts/installers.mjs builds them; the update check in
 * src/main/updates.ts looks them up): `nullcode-<version>-<os>-<arch>.<ext>`.
 */

/** Release names of Electron's platforms (`darwin` and `win32` read badly in a file name). */
export const RELEASE_OS: Readonly<Record<string, string>> = { darwin: 'mac', win32: 'win', linux: 'linux' };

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
  return `nullcode-${version}-${RELEASE_OS[platform] ?? platform}-${arch}.${ext}`;
}
