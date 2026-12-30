#!/usr/bin/env node
/**
 * Checksums were computed once from the downloaded archives (2026-11-28). ripgrep publishes a
 * `.sha256` file per asset and every ripgrep value below matches it; fd publishes no checksums,
 * so its values are pinned on first download (trust on first use).
 *
 * Extraction is pure Node (zlib + small tar and zip readers), so any host can fetch any target.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { errorMessage } from '../src/shared/errors.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
export const BIN_ROOT = path.join(ROOT, 'resources', 'bin');
export const SPEECH_DIR = path.join(ROOT, 'resources', 'speech');
const FD_VERSION = '10.5.2';
const RG_VERSION = '15.2.0';
const DOWNLOAD_TIMEOUT_MS = 120_000;
const STAMP_FILE = '.tools.json';

/**
 * @typedef {{ tool: 'fd' | 'rg', url: string, sha256: string, binary: string }} Asset
 * @typedef {{ target: string, assets: Asset[] }} TargetSpec
 */

const TRIPLES = {
  'darwin-arm64': { triple: 'aarch64-apple-darwin', ext: 'tar.gz', exe: '' },
  'linux-x64': { triple: 'x86_64-unknown-linux-musl', ext: 'tar.gz', exe: '' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-musl', ext: 'tar.gz', exe: '' },
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', ext: 'zip', exe: '.exe' },
};

const SHA256 = {
  'fd-v10.5.2-aarch64-apple-darwin.tar.gz': '81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162',
  'fd-v10.5.2-x86_64-unknown-linux-musl.tar.gz': '7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694',
  'fd-v10.5.2-aarch64-unknown-linux-musl.tar.gz': '63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a',
  'fd-v10.5.2-x86_64-pc-windows-msvc.zip': '7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6',
  'ripgrep-15.2.0-aarch64-apple-darwin.tar.gz': '3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4',
  'ripgrep-15.2.0-x86_64-unknown-linux-musl.tar.gz': '33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c',
  'ripgrep-15.2.0-aarch64-unknown-linux-musl.tar.gz': '800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915',
  'ripgrep-15.2.0-x86_64-pc-windows-msvc.zip': '71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5',
};

const TINYASR = 'https://raw.githubusercontent.com/dkaraush/tinyasr/ded454fb883c967cbb970a866170ada4b7f85fc9';
/**
 * Voice input, the same files on every platform: tinyasr's WebAssembly, its English, Russian and
 * Ukrainian model, Silero VAD and the language detector. Never an older commit: up to this one they
 * were under the GPL. Neither project publishes checksums: pinned on first download (2026-12-29).
 * @type {{ name: string, url: string, sha256: string }[]}
 */
const SPEECH = [
  { name: 'tinyasr-relaxed.wasm', url: `${TINYASR}/web/tinyasr-relaxed.wasm`, sha256: '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d' },
  { name: 'en-ru-uk.tzf.gz', url: `${TINYASR}/models/en-ru-uk.tzf.gz`, sha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53' },
  { name: 'silero_vad.onnx.gz', url: `${TINYASR}/models/silero_vad.onnx.gz`, sha256: '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13' },
  { name: 'tinylid.bin.gz', url: `${TINYASR}/models/tinylid.bin.gz`, sha256: '3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79' },
  { name: 'LICENSE-tinyasr', url: `${TINYASR}/LICENSE`, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' },
  { name: 'LICENSE-silero-vad', url: 'https://raw.githubusercontent.com/snakers4/silero-vad/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/LICENSE', sha256: '2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b' },
];

const LICENSE_FILES = new Set(['LICENSE-MIT', 'LICENSE-APACHE', 'UNLICENSE', 'COPYING']);

/** @returns {string[]} */
export function targets() {
  return Object.keys(TRIPLES);
}

/**
 * @param {string} target
 * @returns {TargetSpec}
 */
export function targetSpec(target) {
  const info = TRIPLES[/** @type {keyof typeof TRIPLES} */ (target)];
  if (!info) throw new Error(`unsupported target ${target}; known: ${targets().join(', ')}`);
  const fdName = `fd-v${FD_VERSION}-${info.triple}.${info.ext}`;
  const rgName = `ripgrep-${RG_VERSION}-${info.triple}.${info.ext}`;
  /** @param {string} name */
  const sha = (name) => {
    const value = SHA256[/** @type {keyof typeof SHA256} */ (name)];
    if (!value) throw new Error(`no pinned SHA256 for ${name}`);
    return value;
  };
  return {
    target,
    assets: [
      { tool: 'fd', url: `https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/${fdName}`, sha256: sha(fdName), binary: `fd${info.exe}` },
      { tool: 'rg', url: `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/${rgName}`, sha256: sha(rgName), binary: `rg${info.exe}` },
    ],
  };
}

/**
 * Reads the regular files of a (decompressed) ustar/pax/GNU tar archive.
 * @param {Buffer} tar
 * @returns {Map<string, { data: Buffer, mode: number }>}
 */
export function readTar(tar) {
  /** @type {Map<string, { data: Buffer, mode: number }>} */
  const files = new Map();
  let offset = 0;
  /** @type {string | null} */
  let longName = null;
  /** @param {Buffer} buf @param {number} start @param {number} len */
  const str = (buf, start, len) => {
    const slice = buf.subarray(start, start + len);
    const nul = slice.indexOf(0);
    return slice.subarray(0, nul < 0 ? len : nul).toString('utf8');
  };
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseInt(str(header, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] ?? 48);
    const prefix = str(header, 345, 155);
    let name = longName ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100));
    longName = null;
    const mode = parseInt(str(header, 100, 8).trim() || '0', 8);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    if (type === 'L') {
      longName = str(data, 0, size);
    } else if (type === 'x') {
      const match = /\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (match?.[1]) longName = match[1];
    } else if (type === '0' || type === '\0') {
      files.set(name, { data: Buffer.from(data), mode });
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return files;
}

/**
 * @param {Buffer} zip
 * @returns {Map<string, { data: Buffer, mode: number }>}
 */
export function readZip(zip) {
  /** @type {Map<string, { data: Buffer, mode: number }>} */
  const files = new Map();
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: no end of central directory');
  const count = zip.readUInt16LE(eocd + 10);
  let entry = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(entry) !== 0x02014b50) throw new Error('zip: bad central directory entry');
    const method = zip.readUInt16LE(entry + 10);
    const compressedSize = zip.readUInt32LE(entry + 20);
    const nameLength = zip.readUInt16LE(entry + 28);
    const extraLength = zip.readUInt16LE(entry + 30);
    const commentLength = zip.readUInt16LE(entry + 32);
    const localOffset = zip.readUInt32LE(entry + 42);
    const name = zip.subarray(entry + 46, entry + 46 + nameLength).toString('utf8');
    entry += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`zip: bad local header for ${name}`);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    if (method !== 0 && method !== 8) throw new Error(`zip: unsupported method ${method} for ${name}`);
    files.set(name, { data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw), mode: 0o644 });
  }
  return files;
}

/**
 * @param {Uint8Array} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Statuses of a server that may answer the next request: release downloads now and then fail once in CI. */
const RETRY_STATUS = (/** @type {number} */ status) => status === 408 || status === 429 || status >= 500;
const DOWNLOAD_ATTEMPTS = 3;

/**
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<Buffer>}
 */
async function download(url, timeoutMs) {
  for (let attempt = 1; ; attempt++) {
    /** @type {unknown} */
    let failure;
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      failure = new Error(`GET ${url}: HTTP ${response.status}`);
      if (!RETRY_STATUS(response.status)) throw failure;
    } catch (error) {
      if (error === failure) throw error;
      failure = error;
    }
    if (attempt === DOWNLOAD_ATTEMPTS) throw failure;
    await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
  }
}

/**
 * @param {string} url
 * @param {string} sha256
 * @param {number} [timeoutMs]
 * @returns {Promise<Buffer>}
 */
export async function downloadVerified(url, sha256, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
  const data = await download(url, timeoutMs);
  const actual = sha256Hex(data);
  if (actual !== sha256) throw new Error(`SHA256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
  return data;
}

/**
 * @param {string} target
 * @param {{ force?: boolean, binRoot?: string }} [options]
 * @returns {Promise<'fetched' | 'up-to-date'>}
 */
export async function fetchTarget(target, { force = false, binRoot = BIN_ROOT } = {}) {
  const spec = targetSpec(target);
  const dir = path.join(binRoot, target);
  const stamp = JSON.stringify(spec.assets.map((a) => a.sha256));
  if (!force) {
    try {
      if ((await readFile(path.join(dir, STAMP_FILE), 'utf8')) === stamp) return 'up-to-date';
    } catch {
      // No stamp yet: fetch.
    }
  }
  /** @type {Array<{ asset: Asset, files: Map<string, { data: Buffer, mode: number }> }>} */
  const extracted = [];
  for (const asset of spec.assets) {
    const archive = await downloadVerified(asset.url, asset.sha256);
    const files = asset.url.endsWith('.zip') ? readZip(archive) : readTar(gunzipSync(archive));
    extracted.push({ asset, files });
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const { asset, files } of extracted) {
    let found = false;
    for (const [name, file] of files) {
      const base = path.posix.basename(name);
      if (base === asset.binary) {
        const out = path.join(dir, asset.binary);
        await writeFile(out, file.data);
        await chmod(out, 0o755);
        found = true;
      } else if (LICENSE_FILES.has(base)) {
        const licenseDir = path.join(dir, 'licenses', asset.tool);
        await mkdir(licenseDir, { recursive: true });
        await writeFile(path.join(licenseDir, base), file.data);
      }
    }
    if (!found) throw new Error(`${asset.url} has no ${asset.binary}`);
  }
  await writeFile(path.join(dir, STAMP_FILE), stamp);
  return 'fetched';
}

/**
 * @param {{ force?: boolean, dir?: string }} [options]
 * @returns {Promise<'fetched' | 'up-to-date'>}
 */
export async function fetchSpeech({ force = false, dir = SPEECH_DIR } = {}) {
  await mkdir(dir, { recursive: true });
  let fetched = false;
  for (const { name, url, sha256 } of SPEECH) {
    const file = path.join(dir, name);
    const present = force ? null : await readFile(file).catch(() => null);
    if (present && sha256Hex(present) === sha256) continue;
    await writeFile(file, await downloadVerified(url, sha256));
    fetched = true;
  }
  return fetched ? 'fetched' : 'up-to-date';
}

/** @returns {string} */
export function currentTarget() {
  return `${process.platform}-${process.arch}`;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { target: { type: 'string', multiple: true }, all: { type: 'boolean' }, force: { type: 'boolean' } } });
  const wanted = values.all ? targets() : (values.target ?? [currentTarget()]);
  const force = values.force === true;
  try {
    for (const target of wanted) {
      const result = await fetchTarget(target, { force });
      console.log(`fetch-tools: ${target} ${result} (fd ${FD_VERSION}, ripgrep ${RG_VERSION}) -> ${path.relative(ROOT, path.join(BIN_ROOT, target))}`);
    }
    console.log(`fetch-tools: speech model ${await fetchSpeech({ force })} -> ${path.relative(ROOT, SPEECH_DIR)}`);
  } catch (error) {
    console.error(`fetch-tools: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}
