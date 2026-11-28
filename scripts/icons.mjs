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
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './build.mjs';

const DIR = path.join(ROOT, 'resources', 'icon');
/** Sizes at or below this use icon-small.svg. */
const SMALL_MAX = 32;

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
 * Renders one PNG.
 * @param {string} tmp
 * @param {number} size
 * @param {number} margin
 * @returns {Promise<string>} The PNG's path.
 */
async function render(tmp, size, margin) {
  const source = await readFile(path.join(DIR, size <= SMALL_MAX ? 'icon-small.svg' : 'icon.svg'), 'utf8');
  const name = `${size}-${margin}`;
  const svg = path.join(tmp, `${name}.svg`);
  const png = path.join(tmp, `${name}.png`);
  await writeFile(svg, sized(source, size, margin));
  execFileSync('sips', ['-s', 'format', 'png', svg, '--out', png], { stdio: 'ignore' });
  return png;
}

/**
 * Packs PNGs into an ICO (each entry stores the PNG as is; Windows Vista and later read those).
 * @param {{ size: number, data: Buffer }[]} images
 */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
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
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'nullcode-icons-'));
  try {
    // Apple's macOS icon grid: an 824 px body on a 1024 px canvas (what other apps' icns use).
    const MAC_MARGIN = 100 / 1024;
    const iconset = path.join(tmp, 'icon.iconset');
    await mkdir(iconset);
    for (const base of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const png = await render(tmp, base * scale, MAC_MARGIN);
        await writeFile(path.join(iconset, `icon_${base}x${base}${scale === 2 ? '@2x' : ''}.png`), await readFile(png));
      }
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(DIR, 'icon.icns')]);

    const sizes = [16, 24, 32, 48, 64, 128, 256];
    const images = [];
    for (const size of sizes) images.push({ size, data: await readFile(await render(tmp, size, 0)) });
    await writeFile(path.join(DIR, 'icon.ico'), ico(images));
    await writeFile(path.join(DIR, 'icon.png'), await readFile(await render(tmp, 512, 0)));
    console.log(`icons: wrote ${['icon.icns', 'icon.ico', 'icon.png'].map((f) => path.relative(ROOT, path.join(DIR, f))).join(', ')}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
