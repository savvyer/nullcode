/**
 * Writes an asar archive without a packaging dependency. The layout follows Electron's reader
 * (shell/common/asar/archive.cc): a pickle holding the JSON header's size, then a pickle holding the
 * header string, then the files' bytes back to back. Every file carries the integrity record
 * Electron checks when the EnableEmbeddedAsarIntegrityValidation fuse is on, computed as
 * @electron/asar does (src/integrity.ts): SHA-256 of the file and of each 4 MiB block, the last,
 * possibly empty, block always included.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const BLOCK_SIZE = 4 * 1024 * 1024;

/**
 * @typedef {{ size: number, offset: string, integrity: { algorithm: 'SHA256', hash: string, blockSize: number, blocks: string[] } }} FileEntry
 * @typedef {{ files: Record<string, FileEntry | DirEntry> }} DirEntry
 */

/** @param {Buffer} data */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {Buffer} data */
export function fileIntegrity(data) {
  const blocks = [];
  let start = 0;
  for (; start + BLOCK_SIZE <= data.length; start += BLOCK_SIZE) blocks.push(sha256(data.subarray(start, start + BLOCK_SIZE)));
  blocks.push(sha256(data.subarray(start)));
  return { algorithm: /** @type {const} */ ('SHA256'), hash: sha256(data), blockSize: BLOCK_SIZE, blocks };
}

/**
 * @param {string} srcDir Regular files and folders only.
 * @param {string} file
 * @returns {Promise<{ headerHash: string }>} SHA-256 of the header string, which Electron checks
 *   against the hash embedded in the app (Info.plist `ElectronAsarIntegrity` on macOS).
 */
export async function writeAsar(srcDir, file) {
  /** @type {Buffer[]} */
  const contents = [];
  let offset = 0;
  /** @param {string} dir @returns {Promise<DirEntry>} */
  const walk = async (dir) => {
    /** @type {Record<string, FileEntry | DirEntry>} */
    const files = {};
    // Sorted, so the same input gives the same archive and header hash.
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files[entry.name] = await walk(full);
      else if (entry.isFile()) {
        const data = await readFile(full);
        files[entry.name] = { size: data.length, offset: String(offset), integrity: fileIntegrity(data) };
        offset += data.length;
        contents.push(data);
      } else throw new Error(`asar: ${full} is neither a file nor a folder`);
    }
    return { files };
  };
  const header = JSON.stringify(await walk(srcDir));
  const headerBytes = Buffer.from(header, 'utf8');
  const padded = (headerBytes.length + 3) & ~3;
  // Pickle: payload size, then the string as length + bytes padded to 4.
  const headerPickle = Buffer.alloc(8 + padded);
  headerPickle.writeUInt32LE(4 + padded, 0);
  headerPickle.writeUInt32LE(headerBytes.length, 4);
  headerBytes.copy(headerPickle, 8);
  const sizePickle = Buffer.alloc(8);
  sizePickle.writeUInt32LE(4, 0);
  sizePickle.writeUInt32LE(headerPickle.length, 4);
  await writeFile(file, Buffer.concat([sizePickle, headerPickle, ...contents]));
  return { headerHash: sha256(headerBytes) };
}
