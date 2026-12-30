/** Which installer this copy of the app has, and what it runs; no `electron` import, so tests can run it. */
import path from 'node:path';
import { AppFailure } from '../shared/errors.ts';
import { APP_NAME } from '../shared/release.ts';
import type { UpdateFile, UpdateInstaller } from './updates.ts';

export interface Quitter {
  exists(file: string): boolean;
  /** `code` null: it could not be started. */
  run(command: string, args: string[]): Promise<{ code: number | null; output: string }>;
  /** Quits the app and starts the program on the way out. */
  quitAndRun(command: string, args: string[]): void;
  /** macOS; rejects when the update is refused, otherwise the app quits. */
  squirrel(file: string, update: UpdateFile): Promise<never>;
}

/** Where the .deb and the .rpm put the app (scripts/installers.mjs). */
const LINUX_APP = `/opt/${APP_NAME}/${APP_NAME}`;
/** pkexec's exit code when the user dismisses the password dialog. */
const PKEXEC_DISMISSED = 126;

/** @returns null for a copy without an installer (unpacked by hand): it is updated the way it came. */
export async function updateInstaller(platform: string, execPath: string, q: Quitter): Promise<UpdateInstaller | null> {
  if (platform === 'darwin') return { ext: 'zip', install: (file, update) => q.squirrel(file, update) };
  if (platform === 'win32') {
    if (!q.exists(path.win32.join(path.win32.dirname(execPath), 'unins000.exe'))) return null;
    return {
      ext: 'exe',
      // /relaunch=1 is the installer's own switch (scripts/installers.mjs).
      install: async (file) => q.quitAndRun(file, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER', '/FORCECLOSEAPPLICATIONS', '/relaunch=1']),
    };
  }
  if (platform !== 'linux' || execPath !== LINUX_APP || !q.exists('/usr/bin/pkexec')) return null;
  const owns = async (command: string, args: string[]) => q.exists(command) && (await q.run(command, args)).code === 0;
  const install = (ext: string, manager: string, args: string[]): UpdateInstaller => ({
    ext,
    install: async (file) => {
      const { code, output } = await q.run('pkexec', [manager, ...args, file]);
      if (code === PKEXEC_DISMISSED) throw new AppFailure('cancelled', 'the password dialog was dismissed');
      if (code !== 0) throw new Error(`${path.posix.basename(manager)} failed (${code ?? 'not started'}): ${output.slice(-1000)}`);
      // Not app.relaunch(): it starts from the running executable, which the package has just replaced.
      q.quitAndRun('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; exec "$2"', 'sh', String(process.pid), LINUX_APP]);
    },
  });
  if (q.exists('/usr/bin/apt-get') && await owns('/usr/bin/dpkg-query', ['-S', LINUX_APP])) return install('deb', '/usr/bin/apt-get', ['install', '-y']);
  if (await owns('/usr/bin/rpm', ['-qf', LINUX_APP])) {
    if (q.exists('/usr/bin/dnf')) return install('rpm', '/usr/bin/dnf', ['install', '-y']);
    if (q.exists('/usr/bin/zypper')) return install('rpm', '/usr/bin/zypper', ['--non-interactive', 'install', '--allow-unsigned-rpm']);
  }
  return null;
}
