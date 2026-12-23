/**
 * Attachments picked with the "+" dialog are held by opaque token: the renderer never supplies a
 * path to read. A prompt is assembled from attachments the way pi's CLI does for `@file` arguments
 * (cli/file-processor.js): text files inline as `<file name="...">` blocks, images as
 * `ImageContent` in the `images` field of the RPC `prompt`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_ATTACHMENT_BYTES, type AttachmentInfo, type FileEntry, type PromptAttachment, type RejectedFile } from '../shared/api.ts';
import { chatBlock, fileBlock } from '../shared/attachment-blocks.ts';
import { AppFailure } from '../shared/errors.ts';
import { fuzzyMatch, lastSegment, rankEntries, splitQuery, type RankedCandidate } from '../shared/fuzzy.ts';
import { IMAGE_MIME_TYPES, type ImageContent } from '../shared/pi-types.ts';
import { isPathInside } from './fs-util.ts';

const run = promisify(execFile);

export const FILE_LIMITS = {
  /** Candidates fd returns per "@" query before ranking. */
  listEntries: 5_000,
  /** Candidates whose modification time is read for ranking. */
  statEntries: 500,
  listTimeoutMs: 10_000,
  /** An fd listing is reused this long, for the same query and for longer filters of it. */
  listCacheMs: 5_000,
  listCacheSize: 64,
  /** Largest fd output read (bytes). */
  listOutputBytes: 64 * 1024 * 1024,
  textBytes: 1024 * 1024,
  imageBytes: MAX_ATTACHMENT_BYTES,
  /** Total inlined text per prompt. */
  promptTextBytes: 4 * 1024 * 1024,
  chatChars: 64 * 1024,
  folderEntries: 200,
  pendingAttachments: 100,
  /** Pasted and dropped files wait in memory. */
  pendingBytes: 200 * 1024 * 1024,
};

/** By content only: a picture saved under another format's extension is still a picture. */
const IMAGE_TYPES: Array<{ mime: (typeof IMAGE_MIME_TYPES)[number]; magic: (b: Buffer) => boolean }> = [
  { mime: 'image/png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  { mime: 'image/webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/**
 * fd pattern for "@" filter text: its characters in order with anything between (a case-insensitive
 * subsequence of the basename), regex metacharacters escaped. A composed character also matches its
 * decomposed form, which file names on macOS often hold.
 * @param text Filter text without `/`.
 */
export function fuzzyPattern(text: string): string {
  return [...text.normalize('NFC')].map((c) => {
    const decomposed = c.normalize('NFD');
    return decomposed === c ? c.replace(/[\\^$.*+?()[\]{}|-]/g, '\\$&') : `(?:${c}|${decomposed})`;
  }).join('.*');
}

async function head(file: string, bytes: number): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function classifyFile(file: string): Promise<{ kind: 'image' | 'text'; mimeType: string; size: number }> {
  const info = await stat(file);
  if (!info.isFile()) throw new AppFailure('unsupported-file', `${path.basename(file)} is not a file`);
  return classify(path.basename(file), info.size, await head(file, HEAD_BYTES));
}

const HEAD_BYTES = 8192;

/** @param start The content's first `HEAD_BYTES`. */
function classify(name: string, size: number, start: Buffer): { kind: 'image' | 'text'; mimeType: string; size: number } {
  const image = IMAGE_TYPES.find((type) => type.magic(start));
  if (image) {
    if (size > FILE_LIMITS.imageBytes) throw new AppFailure('too-large', `${name} is larger than ${FILE_LIMITS.imageBytes} bytes`);
    return { kind: 'image', mimeType: image.mime, size };
  }
  if (start.includes(0)) throw new AppFailure('unsupported-file', `${name} is a binary file`);
  if (size > FILE_LIMITS.textBytes) throw new AppFailure('too-large', `${name} is larger than ${FILE_LIMITS.textBytes} bytes`);
  return { kind: 'text', mimeType: 'text/plain', size };
}

const rejection = (name: string, error: unknown): RejectedFile => ({ name, reason: error instanceof AppFailure ? (error.error.code === 'too-large' ? 'too-large' : 'unsupported-file') : 'unreadable' });

export interface PromptContext {
  cwd: string;
  /** How the agent names a file of the host's. */
  shownPath?: (file: string) => string;
  /** Transcript text of another session, or null when unknown. */
  transcript: (sessionId: string) => Promise<{ title: string; text: string } | null>;
  /** The block and picture of an element picked in the built-in browser (throws when it expired); `taken` forgets it. */
  element?: (token: string) => { block: string; image: ImageContent | null; taken?: () => void };
}

export class FileService {
  readonly #fdPath: string | null;
  /** fd results by project and folder: the filter they were run for, the candidates with known mtimes. */
  #listings = new Map<string, { at: number; rest: string; entries: RankedCandidate[]; truncated: boolean }>();
  #attachments = new Map<string, { info: AttachmentInfo } & ({ file: string } | { data: Buffer })>();

  /** @param fdPath Bundled fd binary, or null when missing (listing then fails with `tool-missing`). */
  constructor(fdPath: string | null) {
    this.#fdPath = fdPath;
  }

  /**
   * Lists files and folders of a project for "@". The query is `<folder>/<filter>`: without a
   * folder and filter, the top level; inside a folder, its direct children; with a filter and no
   * folder, matches anywhere in the project. fd does the filtering (a fuzzy basename pattern), so
   * typing narrows the search instead of cutting an unranked listing; a longer filter of a complete
   * recent listing is filtered in memory instead. Results are ranked by `rankEntries` (match,
   * depth, modification time).
   * @param projectDir Absolute project folder (validated by the caller as a known project).
   * @returns Ranked entries; `truncated` when fd hit its candidate limit.
   */
  async list(projectDir: string, query: string, limit: number): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    const { dir, rest: typed } = splitQuery(query);
    const rest = typed.normalize('NFC');
    const key = `${projectDir}\0${dir}`;
    const cached = this.#listings.get(key);
    // An empty filter without a folder lists only the top level, so it is no superset of a filter.
    const reusable = cached && Date.now() - cached.at < FILE_LIMITS.listCacheMs && (cached.rest === rest || (!cached.truncated && (cached.rest !== '' || dir !== '') && rest.toLowerCase().startsWith(cached.rest.toLowerCase())));
    let candidates: RankedCandidate[];
    let truncated: boolean;
    if (reusable) {
      candidates = cached.entries.filter((e) => fuzzyMatch(lastSegment(e.path), rest));
      truncated = cached.truncated;
    } else {
      if (dir) {
        const folder = await this.#resolveInProject(projectDir, dir);
        if (!(await stat(folder)).isDirectory()) return { entries: [], truncated: false };
      }
      const args: string[] = [];
      if (!rest || dir) args.push('--max-depth', '1');
      if (rest) args.push('--ignore-case');
      args.push('--', rest ? fuzzyPattern(rest) : '^');
      if (dir) args.push(dir);
      const found = await this.#find(projectDir, args, FILE_LIMITS.listEntries);
      candidates = found.entries;
      truncated = found.truncated;
      this.#listings.delete(key);
      this.#listings.set(key, { at: Date.now(), rest, entries: candidates, truncated });
      while (this.#listings.size > FILE_LIMITS.listCacheSize) this.#listings.delete(this.#listings.keys().next().value!);
    }
    await this.#addMtimes(projectDir, candidates, rest);
    return { entries: rankEntries(candidates, rest, limit), truncated };
  }

  /** Reads modification times of the best candidates (by match and depth) that have none yet, for ranking. */
  async #addMtimes(projectDir: string, entries: RankedCandidate[], rest: string): Promise<void> {
    const best = new Set(rankEntries(entries, rest, FILE_LIMITS.statEntries).map((e) => e.path));
    await Promise.all(entries.map(async (entry) => {
      if (entry.mtimeMs !== undefined || !best.has(entry.path)) return;
      try {
        entry.mtimeMs = (await stat(path.join(projectDir, entry.path))).mtimeMs;
      } catch {
        // Deleted since fd listed it: rank it as unchanged for a long time.
        entry.mtimeMs = 0;
      }
    }));
  }

  /** Files and folders, and links to them that stay in the project (`#resolveInProject`), as what they lead to. */
  async #find(projectDir: string, args: string[], max: number): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    // fd does not say which of its results are links: they are searched apart.
    const [found, links] = await Promise.all([this.#fd(projectDir, ['--type', 'f', '--type', 'd', ...args], max), this.#fd(projectDir, ['--type', 'l', ...args], max)]);
    const led = await Promise.all(links.entries.map(async ({ path: link }): Promise<FileEntry[]> => {
      try {
        const dir = (await stat(await this.#resolveInProject(projectDir, link))).isDirectory();
        return [{ path: dir ? `${link}/` : link, dir }];
      } catch {
        // Broken, or leads outside the project.
        return [];
      }
    }));
    return { entries: [...found.entries, ...led.flat()], truncated: found.truncated || links.truncated };
  }

  /** Runs the bundled fd in a project with the shared flags (hidden files, .gitignore, `/`). */
  async #fd(projectDir: string, args: string[], max: number): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    if (!this.#fdPath) throw new AppFailure('tool-missing', 'fd is not bundled; run node scripts/fetch-tools.mjs');
    let output: string;
    try {
      ({ stdout: output } = await run(this.#fdPath, ['--hidden', '--exclude', '.git', '--no-require-git', '--color', 'never', '--path-separator', '/', '--max-results', String(max), ...args], {
        cwd: projectDir,
        timeout: FILE_LIMITS.listTimeoutMs,
        maxBuffer: FILE_LIMITS.listOutputBytes,
        windowsHide: true,
        encoding: 'utf8',
      }));
    } catch (error) {
      const e = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      if (typeof e.code === 'string' && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new AppFailure('tool-missing', `fd failed to start: ${e.message}`);
      throw new AppFailure('internal', e.killed ? `fd did not finish in ${FILE_LIMITS.listTimeoutMs} ms` : `fd exited ${String(e.code)}: ${(e.stderr ?? '').trim().slice(-4000)}`);
    }
    const entries = output.split('\n').filter(Boolean).map((line) => {
      const p = line.replace(/^\.\//, '');
      return { path: p, dir: p.endsWith('/') };
    });
    return { entries, truncated: entries.length >= max };
  }

  async register(files: string[]): Promise<{ attachments: AttachmentInfo[]; rejected: RejectedFile[] }> {
    const attachments: AttachmentInfo[] = [];
    const rejected: RejectedFile[] = [];
    for (const file of files) {
      try {
        const { kind, mimeType, size } = await classifyFile(file);
        const info: AttachmentInfo = { token: randomUUID(), name: path.basename(file), size, kind, mimeType };
        this.#attachments.set(info.token, { file, info });
        attachments.push(info);
      } catch (error) {
        rejected.push(rejection(path.basename(file), error));
      }
    }
    this.#dropOldest();
    return { attachments, rejected };
  }

  /** Takes files the user pasted or dropped. Their names are the page's word: only the last segment counts, and nothing is read or written by it. */
  add(files: ReadonlyArray<{ name: string; data: Uint8Array }>): { attachments: AttachmentInfo[]; rejected: RejectedFile[] } {
    const attachments: AttachmentInfo[] = [];
    const rejected: RejectedFile[] = [];
    let held = 0;
    for (const a of this.#attachments.values()) if ('data' in a) held += a.data.length;
    for (const file of files) {
      const name = lastSegment(file.name.replaceAll('\\', '/')).replace(/\p{Cc}/gu, '').slice(0, 255) || 'file';
      const data = Buffer.from(file.data);
      try {
        const { kind, mimeType, size } = classify(name, data.length, data.subarray(0, HEAD_BYTES));
        held += size;
        if (held > FILE_LIMITS.pendingBytes) throw new AppFailure('too-large', 'too many files wait to be sent');
        const info: AttachmentInfo = { token: randomUUID(), name, size, kind, mimeType };
        this.#attachments.set(info.token, { data, info });
        attachments.push(info);
      } catch (error) {
        rejected.push(rejection(name, error));
      }
    }
    this.#dropOldest();
    return { attachments, rejected };
  }

  #dropOldest(): void {
    while (this.#attachments.size > FILE_LIMITS.pendingAttachments) this.#attachments.delete(this.#attachments.keys().next().value!);
  }

  discard(token: string): void {
    this.#attachments.delete(token);
  }

  /**
   * @returns `taken` forgets the uploads and picked elements used: called once pi accepted the
   *   prompt, so that one that failed can be sent again.
   */
  async buildPrompt(text: string, attachments: PromptAttachment[], ctx: PromptContext): Promise<{ message: string; images: ImageContent[]; taken: () => void }> {
    let blocks = '';
    const images: ImageContent[] = [];
    const used: Array<() => void> = [];
    const shown = (file: string) => ctx.shownPath?.(file) ?? file;
    const addText = (block: string) => {
      if (Buffer.byteLength(blocks) + Buffer.byteLength(block) > FILE_LIMITS.promptTextBytes) throw new AppFailure('too-large', 'attachments exceed the prompt size limit');
      blocks += block;
    };
    /** Text goes in as a block, an image as `ImageContent` plus an empty block. */
    const put = (name: string, kind: 'image' | 'text', mimeType: string, data: Buffer) => {
      if (kind === 'image') images.push({ type: 'image', mimeType, data: data.toString('base64') });
      addText(fileBlock(name, kind === 'image' ? null : decodeText(data)));
    };
    const inline = async (file: string) => {
      const { kind, mimeType } = await classifyFile(file);
      put(shown(file), kind, mimeType, await readFile(file));
    };
    for (const a of attachments) {
      switch (a.kind) {
        case 'upload': {
          const held = this.#attachments.get(a.token);
          if (!held) throw new AppFailure('not-found', 'attachment expired; attach the file again');
          used.push(() => this.discard(a.token));
          if ('file' in held) await inline(held.file);
          else put(held.info.name, held.info.kind, held.info.mimeType, held.data);
          break;
        }
        case 'file': {
          const file = await this.#resolveInProject(ctx.cwd, a.path);
          if ((await stat(file)).isDirectory()) {
            const prefix = a.path.replace(/\/?$/, '/').replace(/^\.\//, '');
            const max = FILE_LIMITS.folderEntries;
            const lines = (await this.#find(ctx.cwd, ['--', '^', prefix], max + 1)).entries.map((e) => e.path);
            if (lines.length > max) lines.splice(max, Infinity, `[the folder has more: only ${max} of its entries are listed]`);
            addText(fileBlock(shown(file + path.sep), lines.join('\n')));
          } else {
            await inline(file);
          }
          break;
        }
        case 'chat': {
          const chat = await ctx.transcript(a.sessionId);
          if (!chat) throw new AppFailure('not-found', `session ${a.sessionId} not found`);
          addText(chatBlock(chat.title, a.sessionId, chat.text.slice(0, FILE_LIMITS.chatChars)));
          break;
        }
        case 'element': {
          if (!ctx.element) throw new AppFailure('not-found', 'the built-in browser is not available');
          const { block, image, taken } = ctx.element(a.token);
          addText(block);
          if (image) images.push(image);
          if (taken) used.push(taken);
          break;
        }
        default:
          a satisfies never;
      }
    }
    return { message: blocks ? `${blocks}${text}` : text, images, taken: () => { for (const forget of used) forget(); } };
  }

  /** Resolves a project-relative path and checks it stays inside the project after symlinks. */
  async #resolveInProject(cwd: string, relative: string): Promise<string> {
    if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new AppFailure('outside-project', `${relative} is not a project-relative path`);
    const root = await realpath(cwd);
    let resolved: string;
    try {
      resolved = await realpath(path.resolve(root, relative));
    } catch {
      throw new AppFailure('not-found', `${relative} does not exist`);
    }
    if (!isPathInside(root, resolved)) throw new AppFailure('outside-project', `${relative} resolves outside the project`);
    return resolved;
  }
}

/** A file's text without its BOM; one in another encoding says so, or the model would take the replacement characters for the content. */
function decodeText(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return `[This file is not valid UTF-8: the bytes that could not be read are shown as \ufffd. To see them, convert the file from its own encoding, e.g. with iconv.]\n${new TextDecoder().decode(bytes)}`;
  }
}
