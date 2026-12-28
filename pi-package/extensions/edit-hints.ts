/**
 * Adds to a failed `edit` where the text it looked for is. pi's error says only that `oldText` was
 * not found or not unique; models then guess again or read the whole file. The hint shows the file's
 * own lines and never applies anything: the model makes the corrected call itself.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readFile, stat } from 'node:fs/promises';
import { toolFile } from './checkpoints.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** A longer block is named by its line numbers only. */
const MAX_SHOWN_LINES = 40;
const MAX_PLACES = 10;

/** How pi words the two errors (pi 1.11.0 `getNotFoundError` and `getDuplicateError`, core/tools/edit-diff.js); the index is there with several edits. */
const NOT_FOUND = /^Could not find (?:the exact text|edits\[(\d+)\]) in /;
const NOT_UNIQUE = /^Found \d+ occurrences of (?:the text|edits\[(\d+)\]) in /;

/** A line number copied from `grep -n` or `cat -n`: `12:`, `12-` or `12` and a tab. */
const LINE_NUMBER = /^\s*\d+(?:[:-]|\t)/;

interface Line { text: string; number: number }

const lf = (text: string) => text.replace(/\r\n?/g, '\n');
const squeeze = (text: string) => text.trim().replace(/\s+/g, ' ');

function lines(text: string): Line[] {
  return text.split('\n').map((line, i) => ({ text: squeeze(line), number: i + 1 })).filter((line) => line.text);
}

/** First and last line numbers of every place where `wanted` stands, whitespace and blank lines aside. */
function places(file: Line[], wanted: string[]): Array<[number, number]> {
  const last = wanted.length - 1;
  // The text may begin and end inside a line, as it may for pi.
  const same = (line: string, want: string, j: number) =>
    last === 0 ? line.includes(want) : j === 0 ? line.endsWith(want) : j === last ? line.startsWith(want) : line === want;
  const found: Array<[number, number]> = [];
  for (let i = 0; i + last < file.length; i++) {
    if (wanted.every((want, j) => same(file[i + j]!.text, want, j))) found.push([file[i]!.number, file[i + last]!.number]);
  }
  return found;
}

const listed = (numbers: number[]) => `${numbers.slice(0, MAX_PLACES).join(', ')}${numbers.length > MAX_PLACES ? ', …' : ''}`;

/** @returns What to add to pi's `error` about an edit of a file with `content`; null when nothing certain can be said. */
export function editHint(error: string, oldTexts: readonly string[], content: string): string | null {
  const missing = NOT_FOUND.exec(error);
  const failed = missing ?? NOT_UNIQUE.exec(error);
  const oldText = failed && oldTexts[Number(failed[1] ?? 0)];
  if (!oldText) return null;
  const file = lf(content);
  const wanted = lf(oldText);

  if (!missing) {
    const starts: number[] = [];
    for (let at = file.indexOf(wanted); at >= 0; at = file.indexOf(wanted, at + wanted.length)) starts.push(file.slice(0, at).split('\n').length);
    // None when pi matched it only with quotes, dashes or trailing spaces evened out.
    return starts.length > 1 ? `It starts at lines ${listed(starts)}.` : null;
  }

  const fileLines = lines(file);
  const asked = wanted.split('\n').filter((line) => line.trim());
  if (asked.length === 0) return null;
  let found = places(fileLines, asked.map(squeeze));
  let differs = 'only whitespace or blank lines differ';
  if (found.length === 0 && asked.every((line) => LINE_NUMBER.test(line))) {
    const bare = asked.map((line) => squeeze(line.replace(LINE_NUMBER, '')));
    if (bare.every(Boolean)) found = places(fileLines, bare);
    differs = 'your oldText has line numbers, which are not in the file';
  }
  if (found.length === 0) return null;
  if (found.length > 1) return `Similar text starts at lines ${listed(found.map(([from]) => from))} of the file; ${differs}. Read them and copy the one you mean.`;
  const [from, to] = found[0]!;
  const where = from === to ? `line ${from}` : `lines ${from}-${to}`;
  if (to - from >= MAX_SHOWN_LINES) return `Similar text is at ${where} of the file; ${differs}. Read them and copy the text exactly.`;
  return `Similar text is at ${where} of the file; ${differs}. The file has:\n${file.split('\n').slice(from - 1, to).join('\n')}`;
}

export default function editHints(pi: ExtensionAPI): void {
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'edit' || !event.isError) return undefined;
    const error = event.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const { path, edits } = event.input as { path?: unknown; edits?: Array<{ oldText?: unknown }> };
    if (typeof path !== 'string' || !Array.isArray(edits)) return undefined;
    let hint: string | null;
    try {
      const file = await toolFile('edit', path, ctx.cwd);
      if ((await stat(file)).size > MAX_FILE_BYTES) return undefined;
      hint = editHint(error, edits.map((edit) => String(edit.oldText ?? '')), await readFile(file, 'utf8'));
    } catch {
      // The file went away since: pi's own error stands.
      return undefined;
    }
    return hint ? { content: [{ type: 'text', text: `${error}\n${hint}` }] } : undefined;
  });
}
