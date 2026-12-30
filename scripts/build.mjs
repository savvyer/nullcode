#!/usr/bin/env node
import * as esbuild from 'esbuild';
import { readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { errorMessage } from '../src/shared/errors.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const DEFAULT_OUT_DIR = path.join(ROOT, 'out');
export const ICON_DIR = path.join(ROOT, 'resources', 'icon');
export const RENDERER_STATIC = ['index.html', 'styles.css'];
/** Our pi package: `extensions/` (bundled to .js), `prompts/` (the slash commands) and the manifest. */
export const PI_PACKAGE_DIR = path.join(ROOT, 'pi-package');
/** @type {{ pi: { extensions: string[], prompts: string[] } }} */
const MANIFEST = JSON.parse(readFileSync(path.join(PI_PACKAGE_DIR, 'package.json'), 'utf8'));
/** The manifest names the bundles, so each entry is the .ts of the same name. */
const EXTENSION_ENTRIES = MANIFEST.pi.extensions.map((file) => path.join('pi-package', file.replace(/\.js$/, '.ts')));

/**
 * @param {string} outDir
 * @param {{ sourcemap?: boolean, test?: boolean }} [options] `sourcemap`: off for the package, nothing
 *   there reads the maps. `test`: the main process starts from test/app/main.ts, which adds the smoke
 *   and e2e modes; a release build (the default) holds none of their code.
 * @returns {{ main: esbuild.BuildOptions, piBridge: esbuild.BuildOptions, speech: esbuild.BuildOptions, preload: esbuild.BuildOptions, renderer: esbuild.BuildOptions, microphone: esbuild.BuildOptions, extensions: esbuild.BuildOptions }}
 */
export function bundleOptions(outDir, { sourcemap = true, test = false } = {}) {
  /** @type {esbuild.BuildOptions} */
  const common = {
    absWorkingDir: ROOT,
    bundle: true,
    sourcemap: sourcemap ? 'linked' : false,
    logLevel: 'warning',
    legalComments: 'none',
  };
  return {
    main: {
      ...common,
      entryPoints: [test ? 'test/app/main.ts' : 'src/main/index.ts'],
      outfile: path.join(outDir, 'main', 'index.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['electron'],
    },
    piBridge: {
      ...common,
      entryPoints: ['src/main/pi/stdin-bridge.ts'],
      outfile: path.join(outDir, 'main', 'pi-bridge.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
    },
    speech: {
      ...common,
      entryPoints: ['src/main/speech/process.ts'],
      outfile: path.join(outDir, 'main', 'speech.js'),
      platform: 'node',
      format: 'esm',
      target: 'node24',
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
    /** The audio thread's script: an AudioWorklet module is a file of its own. */
    microphone: {
      ...common,
      entryPoints: ['src/renderer/microphone-worklet.ts'],
      outfile: path.join(outDir, 'renderer', 'microphone.js'),
      platform: 'browser',
      format: 'esm',
      target: 'es2024',
    },
    extensions: {
      ...common,
      entryPoints: EXTENSION_ENTRIES,
      outdir: path.join(outDir, 'pi-package', 'extensions'),
      platform: 'node',
      format: 'esm',
      // pi requires Node >= 22.19; the extensions run inside pi's process.
      target: 'node22',
      // Type-only imports; pi provides its own copy at runtime.
      external: ['@earendil-works/pi-coding-agent'],
    },
  };
}

/** @param {string} dir The bundle's directory (`<out>/renderer`, or out-mock/). */
export async function copyRendererStatic(dir) {
  await mkdir(dir, { recursive: true });
  await Promise.all(RENDERER_STATIC.map((file) => copyFile(path.join(ROOT, 'src', 'renderer', file), path.join(dir, file))));
}

/**
 * The rest of the pi package next to the bundled extensions.
 * @param {string} outDir
 */
export async function copyPiPackage(outDir) {
  const dir = path.join(outDir, 'pi-package');
  await mkdir(dir, { recursive: true });
  await Promise.all([
    copyFile(path.join(PI_PACKAGE_DIR, 'package.json'), path.join(dir, 'package.json')),
    ...MANIFEST.pi.prompts.map((entry) => cp(path.join(PI_PACKAGE_DIR, entry), path.join(dir, entry), { recursive: true })),
  ]);
}

/**
 * The window icon on Linux and Windows; macOS uses the bundle's icns.
 * @param {string} outDir
 */
export async function copyIcon(outDir) {
  await mkdir(outDir, { recursive: true });
  await copyFile(path.join(ICON_DIR, 'icon.png'), path.join(outDir, 'icon.png'));
}

/**
 * @param {{ outDir?: string, sourcemap?: boolean, test?: boolean }} [options] See `bundleOptions`.
 * @returns {Promise<string>}
 */
export async function build({ outDir = DEFAULT_OUT_DIR, sourcemap = true, test = false } = {}) {
  await rm(outDir, { recursive: true, force: true });
  const options = bundleOptions(outDir, { sourcemap, test });
  await Promise.all([
    esbuild.build(options.main),
    esbuild.build(options.piBridge),
    esbuild.build(options.speech),
    esbuild.build(options.preload),
    esbuild.build(options.renderer),
    esbuild.build(options.microphone),
    esbuild.build(options.extensions),
    copyRendererStatic(path.join(outDir, 'renderer')),
    copyIcon(outDir),
    copyPiPackage(outDir),
  ]);
  return outDir;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, test: { type: 'boolean' } } });
  const outDir = values.out ? path.resolve(values.out) : DEFAULT_OUT_DIR;
  const test = values.test === true;
  const started = performance.now();
  try {
    await build({ outDir, test });
    console.log(`built ${test ? 'test build ' : ''}${path.relative(ROOT, outDir) || outDir} in ${Math.round(performance.now() - started)} ms`);
  } catch (error) {
    // esbuild already printed the diagnostics.
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
