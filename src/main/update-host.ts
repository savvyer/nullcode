/** What the installers (src/main/update-installer.ts) need of Electron and the system. */
import { app, autoUpdater } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { InstallerHost } from './update-installer.ts';

export const electronHost: InstallerHost = {
  exists: existsSync,
  run: (command, args) => new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, output: `${stdout}${stderr}`.trim() || (error?.message ?? '') });
    });
  }),
  quitAndRun: (command, args) => {
    // At `quit` pi and everything else has been stopped (src/main/app.ts, before-quit).
    app.once('quit', () => {
      const child = spawn(command, args, { detached: true, stdio: 'ignore', cwd: path.parse(process.execPath).root });
      child.on('error', (error) => console.error(`nullcode: ${command} did not start: ${error.message}`));
      if (child.pid === undefined) app.relaunch();
      child.unref();
    });
    app.quit();
  },
  /**
   * Squirrel unpacks the archive, accepts it only when its signature meets the running app's
   * designated requirement, and swaps the bundles once the app has quit. A certificate of our own
   * is enough for that; an ad-hoc signature is not, it matches one build only.
   */
  squirrel: async (file, { version, sha256, size }) => {
    const feed = `${file}.json`;
    await writeFile(feed, JSON.stringify({ url: pathToFileURL(file).href, name: version, sha256, size }));
    return new Promise((_resolve, reject) => {
      autoUpdater.removeAllListeners();
      autoUpdater.on('error', reject);
      autoUpdater.once('update-not-available', () => reject(new Error('Squirrel found no update in the downloaded file')));
      autoUpdater.once('update-downloaded', () => autoUpdater.quitAndInstall());
      autoUpdater.setFeedURL({ url: pathToFileURL(feed).href });
      autoUpdater.checkForUpdates();
    });
  },
};
