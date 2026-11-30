/**
 * Project files for the composer: the "@" list (bundled fd, honoring .gitignore), attachments
 * picked with the "+" dialog (held by opaque token; the renderer never supplies a path to read),
 * and assembling a prompt from attachments the way pi's CLI does for `@file` arguments
 * (cli/file-processor.js): text files inline as `<file name="...">` blocks, images as
 * `ImageContent` in the `images` field of the RPC `prompt`.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AttachmentInfo, FileEntry, PromptAttachment } from '../shared/api.ts';
import { chatBlock, fileBlock } from '../shared/attachment-blocks.ts';
import { AppFailure } from '../shared/errors.ts';
import { fuzzyMatch, lastSegment, rankEntries, splitQuery, type RankedCandidate } from '../shared/fuzzy.ts';
import type { ImageContent } from '../shared/pi-types.ts';
import { isPathInside } from './fs-util.ts';

const run = promisify(execFile);

/** Limits of listings and attachments. */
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
  imageBytes: 20 * 1024 * 1024,
  /** Total inlined text per prompt. */
  promptTextBytes: 4 * 1024 * 1024,
  chatChars: 64 * 1024,
  folderEntries: 200,
  pendingAttachments: 100,
};

const IMAGE_TYPES: Record<string, { mime: string; magic: (b: Buffer) => boolean }> = {
  '.png': { mime: 'image/png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  '.jpg': { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.jpeg': { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  '.gif': { mime: 'image/gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  '.webp': { mime: 'image/webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};

/**
 * fd pattern for "@" filter text: its characters in order with anything between (a case-insensitive
 * subsequence of the basename), regex metacharacters escaped.
 * @param text Filter text without `/`.
 * @returns A regex for fd.
 */
export function fuzzyPattern(text: string): string {
  return [...text].map((c) => c.replace(/[\\^$.*+?()[\]{}|-]/g, '\\$&')).join('.*');
}

/** Reads the start of a file. */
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

/**
 * Classifies a file for attaching.
 * @param file Absolute path.
 * @returns Kind, MIME type and size; throws `too-large` / `unsupported-file`.
 */
export async function classifyFile(file: string): Promise<{ kind: 'image' | 'text'; mimeType: string; size: number }> {
  const info = await stat(file);
  if (!info.isFile()) throw new AppFailure('unsupported-file', `${path.basename(file)} is not a file`);
  const start = await head(file, 8192);
  const image = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (image && image.magic(start)) {
    if (info.size > FILE_LIMITS.imageBytes) throw new AppFailure('too-large', `${path.basename(file)} is larger than ${FILE_LIMITS.imageBytes} bytes`);
    return { kind: 'image', mimeType: image.mime, size: info.size };
  }
  if (start.includes(0)) throw new AppFailure('unsupported-file', `${path.basename(file)} is a binary file`);
  if (info.size > FILE_LIMITS.textBytes) throw new AppFailure('too-large', `${path.basename(file)} is larger than ${FILE_LIMITS.textBytes} bytes`);
  return { kind: 'text', mimeType: 'text/plain', size: info.size };
}

/** What `buildPrompt` needs from the rest of the app. */
export interface PromptContext {
  /** Session working directory (project folder). */
  cwd: string;
  /** Transcript text of another session, or null when unknown. */
  transcript: (sessionId: string) => Promise<{ title: string; text: string } | null>;
  /** The block and picture of an element picked in the built-in browser (throws when it expired). */
  element?: (token: string, comment: string) => { block: string; image: ImageContent | null };
}

/** "@" listings, attachment tokens and prompt assembly. */
export class FileService {
  readonly #fdPath: string | null;
  /** fd results by project and folder: the filter they were run for, the candidates with known mtimes. */
  #listings = new Map<string, { at: number; rest: string; entries: RankedCandidate[]; truncated: boolean }>();
  #attachments = new Map<string, { file: string; info: AttachmentInfo }>();

  /**
   * @param fdPath Bundled fd binary, or null when missing (listing then fails with `tool-missing`).
   */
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
   * @param query Text after "@".
   * @param limit Maximum entries.
   * @returns Ranked entries; `truncated` when fd hit its candidate limit.
   */
  async list(projectDir: string, query: string, limit: number): Promise<{ entries: FileEntry[]; truncated: boolean }> {
    const { dir, rest } = splitQuery(query);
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
      const args = ['--type', 'f', '--type', 'd'];
      if (!rest || dir) args.push('--max-depth', '1');
      if (rest) args.push('--ignore-case');
      args.push('--', rest ? fuzzyPattern(rest) : '^');
      if (dir) args.push(dir);
      const found = await this.#fd(projectDir, args, FILE_LIMITS.listEntries);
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

  /**
   * Registers files picked in the "+" dialog.
   * @param files Absolute paths from the system dialog.
   * @returns Descriptors for the renderer; files that cannot be attached are reported in `rejected`.
   */
  async register(files: string[]): Promise<{ attachments: AttachmentInfo[]; rejected: Array<{ name: string; reason: string }> }> {
    const attachments: AttachmentInfo[] = [];
    const rejected: Array<{ name: string; reason: string }> = [];
    for (const file of files) {
      try {
        const { kind, mimeType, size } = await classifyFile(file);
        const info: AttachmentInfo = { token: randomUUID(), name: path.basename(file), size, kind, mimeType };
        this.#attachments.set(info.token, { file, info });
        attachments.push(info);
      } catch (error) {
        rejected.push({ name: path.basename(file), reason: error instanceof AppFailure ? error.error.code : 'unreadable' });
      }
    }
    while (this.#attachments.size > FILE_LIMITS.pendingAttachments) this.#attachments.delete(this.#attachments.keys().next().value!);
    return { attachments, rejected };
  }

  /**
   * Forgets an attachment token.
   * @param token From `register`.
   */
  discard(token: string): void {
    this.#attachments.delete(token);
  }

  /**
   * Builds the RPC prompt fields.
   * @param text What the user typed.
   * @param attachments Validated attachment references.
   * @param ctx Session cwd and transcript access.
   * @returns `message` (inline blocks, then the text) and `images`.
   */
  async buildPrompt(text: string, attachments: PromptAttachment[], ctx: PromptContext): Promise<{ message: string; images: ImageContent[] }> {
    let blocks = '';
    const images: ImageContent[] = [];
    const used: string[] = [];
    const addText = (block: string) => {
      if (Buffer.byteLength(blocks) + Buffer.byteLength(block) > FILE_LIMITS.promptTextBytes) throw new AppFailure('too-large', 'attachments exceed the prompt size limit');
      blocks += block;
    };
    /** Inlines a file: text as a block, an image as `ImageContent` plus an empty block. */
    const inline = async (file: string) => {
      const { kind, mimeType } = await classifyFile(file);
      if (kind === 'image') {
        images.push({ type: 'image', mimeType, data: (await readFile(file)).toString('base64') });
        addText(fileBlock(file, null));
      } else {
        addText(fileBlock(file, stripBom(await readFile(file, 'utf8'))));
      }
    };
    for (const a of attachments) {
      switch (a.kind) {
        case 'upload': {
          const held = this.#attachments.get(a.token);
          if (!held) throw new AppFailure('not-found', 'attachment expired; attach the file again');
          used.push(a.token);
          await inline(held.file);
          break;
        }
        case 'file': {
          const file = await this.#resolveInProject(ctx.cwd, a.path);
          if ((await stat(file)).isDirectory()) {
            const prefix = a.path.replace(/\/?$/, '/').replace(/^\.\//, '');
            const listing = (await this.#fd(ctx.cwd, ['--type', 'f', '--type', 'd', '--', '^', prefix], FILE_LIMITS.folderEntries)).entries;
            addText(fileBlock(file + path.sep, listing.map((e) => e.path).join('\n')));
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
          const { block, image } = ctx.element(a.token, a.comment ?? '');
          addText(block);
          if (image) images.push(image);
          break;
        }
        default:
          a satisfies never;
      }
    }
    for (const token of used) this.#attachments.delete(token);
    return { message: blocks ? `${blocks}${text}` : text, images };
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

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
