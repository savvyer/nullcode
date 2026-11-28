#!/usr/bin/env node
/**
 * Renders the app icon from resources/icon/icon.svg (the artwork) and icon-small.svg (thicker
 * strokes for 16–32 px) into the committed files the build and the packager use:
 * - icon.icns  macOS bundle icon; the artwork sits in Apple's 824/1024 grid with a transparent margin
 * - icon.ico   Windows icon (PNG entries 16–256)
 * - icon.png   512 px window icon for Linux and Windows
 *
 * macOS only (`sips` renders SVG, `iconutil` writes icns). Run it after editing the SVGs and
 * commit the results: CI packages from the committed files.
 *
 * Usage: node scripts/icons.mjs
 */
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ICON_DIR } from './build.mjs';

/** Sizes at or below this use icon-small.svg. */
const SMALL_MAX = 32;
/** Apple's macOS icon grid: an 824 px body on a 1024 px canvas (what other apps' icns use). */
const MAC_MARGIN = 100 / 1024;

/**
 * Rewrites an SVG's root size; with `margin`, scales the artwork into the middle of the canvas.
 * @param {string} svg
 * @param {number} size
 * @param {number} margin Fraction of the size left empty on each side.
 */
function sized(svg, size, margin) {
  const open = /<svg\b[^>]*>/.exec(svg);
  const box = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  if (!open || !box || box[1] !== box[2]) throw new Error('icon SVGs need a square viewBox="0 0 N N" on the root');
  const n = Number(box[1]);
  const body = svg.slice(open.index + open[0].length, svg.lastIndexOf('</svg>'));
  const pad = n * margin / (1 - 2 * margin);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${n + 2 * pad} ${n + 2 * pad}" width="${size}" height="${size}">${body}</svg>`;
}

/**
 * Packs PNGs into an ICO (each entry stores the PNG as is; Windows Vista and later read those).
 * @param {{ size: number, data: Buffer }[]} images
 */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, at);
    header.writeUInt8(size >= 256 ? 0 : size, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(data.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map((image) => image.data)]);
}

if (import.meta.main) {
  if (process.platform !== 'darwin') throw new Error('scripts/icons.mjs runs on macOS only (sips, iconutil)');
  const sources = {
    small: await readFile(path.join(ICON_DIR, 'icon-small.svg'), 'utf8'),
    large: await readFile(path.join(ICON_DIR, 'icon.svg'), 'utf8'),
  };
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'nullcode-icons-'));
  /** @type {Map<string, Promise<string>>} */
  const renders = new Map();
  /**
   * Renders one size once (sips runs in parallel); returns the PNG's path.
   * @param {number} size
   * @param {number} margin
   */
  const render = (size, margin) => {
    const name = `${size}-${margin}`;
    let png = renders.get(name);
    if (!png) {
      png = (async () => {
        const svg = path.join(tmp, `${name}.svg`);
        const out = path.join(tmp, `${name}.png`);
        await writeFile(svg, sized(size <= SMALL_MAX ? sources.small : sources.large, size, margin));
        await promisify(execFile)('sips', ['-s', 'format', 'png', svg, '--out', out]);
        return out;
      })();
      renders.set(name, png);
    }
    return png;
  };
  try {
    const iconset = path.join(tmp, 'icon.iconset');
    await mkdir(iconset);
    const icoSizes = [16, 24, 32, 48, 64, 128, 256];
    const [, icoImages] = await Promise.all([
      Promise.all([16, 32, 128, 256, 512].flatMap((base) => [1, 2].map(async (scale) => {
        await copyFile(await render(base * scale, MAC_MARGIN), path.join(iconset, `icon_${base}x${base}${scale === 2 ? '@2x' : ''}.png`));
      }))),
      Promise.all(icoSizes.map(async (size) => ({ size, data: await readFile(await render(size, 0)) }))),
      render(512, 0).then((png) => copyFile(png, path.join(ICON_DIR, 'icon.png'))),
    ]);
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(ICON_DIR, 'icon.icns')]);
    await writeFile(path.join(ICON_DIR, 'icon.ico'), ico(icoImages));
    console.log('icons: wrote resources/icon/icon.icns, icon.ico, icon.png');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
