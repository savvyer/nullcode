#!/usr/bin/env node
/**
 * Dev loop: esbuild watch for main, preload and renderer, then Electron.
 * - renderer rebuild (or index.html/styles.css edit): copy static files, reload the window
 *   (writes `reload` to Electron's stdin, handled in src/main/index.ts when NULLCODE_DEV=1).
 * - main, preload or pi extension rebuild: restart Electron (which restarts pi).
 * Quitting the app (Cmd+Q; closing the last window on Linux and Windows) ends the dev loop.
 * userData lives in <repo>/.userdata (gitignored).
 */
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { bundleOptions, copyIcon, copyRendererStatic, DEFAULT_OUT_DIR, RENDERER_STATIC, ROOT } from './build.mjs';
import { devElectron } from './dev-app.mjs';

/** The Electron binary (on macOS a copy named nullcode, see scripts/dev-app.mjs), prepared while the first build runs. */
const electronReady = devElectron();
// Handled where it is awaited; this only keeps an early rejection from aborting the process.
electronReady.catch(() => {});
/** Empty until electronReady settles; restarts wait for it (the first start comes after it anyway). */
let electronBinary = '';

const outDir = DEFAULT_OUT_DIR;
const rendererDir = path.join(outDir, 'renderer');
/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
let restarting = false;
let shuttingDown = false;
/** @type {NodeJS.Timeout | undefined} */
let restartTimer;

function startElectron() {
  const proc = spawn(electronBinary, ['.'], {
    cwd: ROOT,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: { ...process.env, NULLCODE_DEV: '1', NULLCODE_USER_DATA: path.join(ROOT, '.userdata') },
  });
  child = proc;
  proc.on('exit', (code, signal) => {
    if (child === proc) child = null;
    if (restarting || shuttingDown) return;
    console.log(`[dev] electron exited (${signal ?? code}); stopping`);
    void shutdown(code ?? 0);
  });
}

/** Restarts Electron after main/preload rebuilds; coalesces bursts. */
function scheduleRestart() {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    if (!electronBinary) return;
    const old = child;
    if (!old) return startElectron();
    console.log('[dev] main/preload changed: restarting electron');
    restarting = true;
    old.once('exit', () => {
      restarting = false;
      startElectron();
    });
    old.kill();
  }, 100);
}

function reloadWindow() {
  if (child?.stdin?.writable) child.stdin.write('reload\n');
}

/**
 * esbuild plugin that resolves `initial` after the first build and calls onRebuild after later ones.
 * @param {string} name
 * @param {() => void | Promise<void>} onRebuild
 * @returns {{ plugin: esbuild.Plugin, initial: Promise<boolean> }} `initial` is false when the first build failed.
 */
function notify(name, onRebuild) {
  /** @type {(ok: boolean) => void} */
  let settleInitial = () => {};
  const initial = new Promise((resolve) => { settleInitial = resolve; });
  let first = true;
  /** @type {esbuild.Plugin} */
  const plugin = {
    name: `notify-${name}`,
    setup(build) {
      build.onEnd(async (result) => {
        const ok = result.errors.length === 0;
        if (first) {
          first = false;
          settleInitial(ok);
          return;
        }
        if (!ok) {
          console.log(`[dev] ${name}: ${result.errors.length} error(s), keeping the previous build`);
          return;
        }
        console.log(`[dev] ${name} rebuilt`);
        await onRebuild();
      });
    },
  };
  return { plugin, initial };
}

/** @param {number} code */
async function shutdown(code) {
  shuttingDown = true;
  await Promise.all(contexts.map((ctx) => ctx.dispose()));
  child?.kill();
  process.exit(code);
}

await rm(outDir, { recursive: true, force: true });
const options = bundleOptions(outDir);
const watchers = {
  main: notify('main', scheduleRestart),
  preload: notify('preload', scheduleRestart),
  extensions: notify('pi-extensions', scheduleRestart),
  renderer: notify('renderer', async () => { await copyRendererStatic(rendererDir); reloadWindow(); }),
};
const contexts = await Promise.all([
  esbuild.context({ ...options.main, plugins: [watchers.main.plugin] }),
  esbuild.context({ ...options.preload, plugins: [watchers.preload.plugin] }),
  esbuild.context({ ...options.renderer, plugins: [watchers.renderer.plugin] }),
  esbuild.context({ ...options.extensions, plugins: [watchers.extensions.plugin] }),
]);
await Promise.all([copyRendererStatic(rendererDir), copyIcon(outDir)]);
// watch() starts with a full build; Electron starts once all first builds succeed.
await Promise.all(contexts.map((ctx) => ctx.watch()));
const initialOk = await Promise.all(Object.values(watchers).map((w) => w.initial));
if (initialOk.includes(false)) {
  console.error('[dev] initial build failed; fix the errors above and rerun');
  await shutdown(1);
}

watch(path.join(ROOT, 'src', 'renderer'), (_event, file) => {
  if (!file || !RENDERER_STATIC.includes(path.basename(file.toString()))) return;
  copyRendererStatic(rendererDir).then(reloadWindow, (error) => console.error('[dev] copy failed', error));
});

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
try {
  electronBinary = await electronReady;
} catch (error) {
  console.error('[dev] could not prepare Electron:', error);
  await shutdown(1);
}
startElectron();
console.log('[dev] watching src/; quit the app or press Ctrl+C to stop');
