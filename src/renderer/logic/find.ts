import type { FileChange } from '../../shared/changes.ts';
import { numberLines, type NumberedLine } from '../../shared/diff.ts';

export interface FindQuery { text: string; matchCase: boolean; wholeWord: boolean; regex: boolean }

/** Where a match is: the characters `from`..`to` of a line of a file's diff. */
export interface Match { file: FileChange; line: NumberedLine; from: number; to: number }

/** Matches counted and shown: a letter in a large diff has more than anyone goes through. */
export const MAX_MATCHES = 5000;
/** The rest of a longer line (minified code) is not searched. */
const MAX_LINE = 10_000;

/** null for an empty query, and for a regular expression that is not one. */
export function pattern({ text, matchCase, wholeWord, regex }: FindQuery): RegExp | null {
  if (!text) return null;
  const source = regex ? text : text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  try {
    return new RegExp(wholeWord ? `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])` : source, matchCase ? 'gu' : 'giu');
  } catch {
    return null;
  }
}

/** Matches in the lines of the diffs, in the order they are shown. */
export function findIn(files: readonly FileChange[], re: RegExp): Match[] {
  const out: Match[] = [];
  for (const file of files) {
    for (const line of file.hunks.flatMap(numberLines)) {
      for (const m of line.text.slice(0, MAX_LINE).matchAll(re)) {
        if (m[0] === '') continue;
        out.push({ file, line, from: m.index, to: m.index + m[0].length });
        if (out.length === MAX_MATCHES) return out;
      }
    }
  }
  return out;
}
