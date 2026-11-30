#!/usr/bin/env node
/**
 * Builds the app into out/ with esbuild's JS API:
 * - out/main/index.js       Electron main (ESM, Node platform, `electron` external)
 * - out/preload/index.cjs   sandboxed preload (CommonJS, only `electron` external)
 * - out/renderer/           renderer bundle (ESM, browser platform) plus index.html and styles.css
 * - out/pi-extensions/      pi extensions loaded with `pi -e` (ESM, Node platform, built-ins only)
 * - out/icon.png            window icon on Linux and Windows, from resources/icon/ (macOS uses the bundle's icns)
 *
 * Usage: node scripts/build.mjs [--out <dir>]. scripts/dev.mjs reuses these options in watch mode.
 */
import * as esbuild from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/shared/errors.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DEFAULT_OUT_DIR = path.join(ROOT, 'out');
/** Icon sources and the files scripts/icons.mjs renders from them. */
export const ICON_DIR = path.join(ROOT, 'resources', 'icon');
/** Renderer files copied verbatim next to the bundle. */
export const RENDERER_STATIC = ['index.html', 'styles.css'];
/** pi extensions in pi-extensions/, bundled to out/pi-extensions/<name>.js. */
export const EXTENSIONS = ['runtime-env', 'checkpoints', 'tasks', 'subagents', 'web', 'titles', 'browser'];

/**
 * Returns the esbuild options of the three bundles.
 * @param {string} outDir Output root.
 * @returns {{ main: esbuild.BuildOptions, preload: esbuild.BuildOptions, renderer: esbuild.BuildOptions, extensions: esbuild.BuildOptions }}
 */
export function bundleOptions(outDir) {
  /** @type {esbuild.BuildOptions} */
  const common = {
    absWorkingDir: ROOT,
    bundle: true,
    sourcemap: 'linked',
    logLevel: 'warning',
    legalComments: 'none',
  };
  return {
    main: {
      ...common,
      entryPoints: ['src/main/index.ts'],
      outfile: path.join(outDir, 'main', 'index.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron'],
    },
    preload: {
      ...common,
      entryPoints: ['src/preload/index.ts'],
      outfile: path.join(outDir, 'preload', 'index.cjs'),
      // A sandboxed preload gets a browser-like global scope whose require() only knows `electron`
      // and a few polyfilled modules, so it is built for the browser platform as CommonJS.
      platform: 'browser',
      format: 'cjs',
      target: 'es2024',
      external: ['electron'],
    },
    renderer: {
      ...common,
      entryPoints: ['src/renderer/index.ts'],
      outfile: path.join(outDir, 'renderer', 'index.js'),
      platform: 'browser',
      format: 'esm',
      target: 'es2024',
    },
    extensions: {
      ...common,
      entryPoints: EXTENSIONS.map((name) => `pi-extensions/${name}.ts`),
      outdir: path.join(outDir, 'pi-extensions'),
      platform: 'node',
      format: 'esm',
      // pi requires Node >= 22.19; the extensions run inside pi's process.
      target: 'node22',
      // Type-only imports; pi provides its own copy at runtime.
      external: ['@earendil-works/pi-coding-agent'],
    },
  };
}

/**
 * Copies index.html and styles.css next to a renderer bundle.
 * @param {string} dir The bundle's directory (`<out>/renderer`, or out-mock/).
 */
export async function copyRendererStatic(dir) {
  await mkdir(dir, { recursive: true });
  await Promise.all(RENDERER_STATIC.map((file) => copyFile(path.join(ROOT, 'src', 'renderer', file), path.join(dir, file))));
}

/**
 * Copies the window icon to `<out>/icon.png`.
 * @param {string} outDir Output root.
 */
export async function copyIcon(outDir) {
  await mkdir(outDir, { recursive: true });
  await copyFile(path.join(ICON_DIR, 'icon.png'), path.join(outDir, 'icon.png'));
}

/**
 * Cleans outDir and builds all bundles.
 * @param {{ outDir?: string }} [options]
 * @returns {Promise<string>} The output root.
 */
export async function build({ outDir = DEFAULT_OUT_DIR } = {}) {
  await rm(outDir, { recursive: true, force: true });
  const options = bundleOptions(outDir);
  await Promise.all([
    esbuild.build(options.main),
    esbuild.build(options.preload),
    esbuild.build(options.renderer),
    esbuild.build(options.extensions),
    copyRendererStatic(path.join(outDir, 'renderer')),
    copyIcon(outDir),
  ]);
  return outDir;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' } } });
  const outDir = values.out ? path.resolve(values.out) : DEFAULT_OUT_DIR;
  const started = performance.now();
  try {
    await build({ outDir });
    console.log(`built ${path.relative(ROOT, outDir) || outDir} in ${Math.round(performance.now() - started)} ms`);
  } catch (error) {
    // esbuild already printed the diagnostics.
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
