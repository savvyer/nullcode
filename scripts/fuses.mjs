/**
 * Electron's fuses without a packaging dependency: a sentinel in the binary, then the wire version,
 * the fuse count and one byte per fuse ('0' off, '1' on, 'r' removed). The order is Electron's
 * build/fuses/fuses.json5 (checked on 45.6.1); a fuse is never reordered there, only appended.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
export const WIRE_VERSION = 1;

export const FUSES = /** @type {const} */ ([
  'RunAsNode',
  'EnableCookieEncryption',
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
  'EnableEmbeddedAsarIntegrityValidation',
  'OnlyLoadAppFromAsar',
  'LoadBrowserProcessSpecificV8Snapshot',
  'GrantFileProtocolExtraPrivileges',
  'WasmTrapHandlers',
]);

/** @typedef {typeof FUSES[number]} FuseName */

/** @param {Buffer} binary @returns {{ start: number, count: number }} Offset of the first fuse byte, and the fuse count. */
function wire(binary) {
  const at = binary.indexOf(SENTINEL);
  if (at < 0) throw new Error('fuses: no fuse sentinel in the binary');
  if (binary.indexOf(SENTINEL, at + 1) >= 0) throw new Error('fuses: more than one fuse sentinel in the binary');
  const version = binary[at + SENTINEL.length];
  if (version !== WIRE_VERSION) throw new Error(`fuses: wire version ${version}, expected ${WIRE_VERSION}`);
  const start = at + SENTINEL.length + 2;
  return { start, count: binary[start - 1] ?? 0 };
}

/**
 * @param {Buffer} binary
 * @returns {Partial<Record<FuseName, boolean>>} Removed fuses and ones this list does not know are left out.
 */
export function readFuseWire(binary) {
  const { start, count } = wire(binary);
  /** @type {Partial<Record<FuseName, boolean>>} */
  const fuses = {};
  FUSES.forEach((name, i) => {
    if (i >= count) return;
    const value = String.fromCharCode(binary[start + i] ?? 0);
    if (value === '0' || value === '1') fuses[name] = value === '1';
  });
  return fuses;
}

/**
 * @param {Buffer} binary Changed in place.
 * @param {Partial<Record<FuseName, boolean>>} wanted
 */
export function setFuseWire(binary, wanted) {
  const { start, count } = wire(binary);
  for (const [name, on] of Object.entries(wanted)) {
    const i = FUSES.indexOf(/** @type {FuseName} */ (name));
    if (i < 0 || i >= count) throw new Error(`fuses: this Electron has no fuse ${name}`);
    const current = String.fromCharCode(binary[start + i] ?? 0);
    if (current === 'r') throw new Error(`fuses: ${name} was removed from this Electron`);
    binary[start + i] = (on ? '1' : '0').charCodeAt(0);
  }
}

/**
 * @param {string} executable The app's executable (`Contents/MacOS/<name>` on macOS).
 * @param {string} platform
 * @returns {string} The binary that holds the fuses: the executable, or the Electron Framework on macOS.
 */
export function fuseBinary(executable, platform) {
  if (platform !== 'darwin') return executable;
  return path.join(path.dirname(executable), '..', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework');
}

/**
 * @param {string} file See `fuseBinary`.
 * @param {Partial<Record<FuseName, boolean>>} wanted
 */
export async function setFuses(file, wanted) {
  const binary = await readFile(file);
  setFuseWire(binary, wanted);
  await writeFile(file, binary);
}
