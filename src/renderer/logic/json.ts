/** JSON for the settings editor: tokens to highlight and parse errors with a line and column. */
import { isRecord } from '../../shared/guards.ts';

export type JsonTokenKind = 'key' | 'string' | 'number' | 'literal' | 'punct' | 'space' | 'other';
export interface JsonToken { kind: JsonTokenKind; text: string }

const TOKEN = /("(?:[^"\\\n]|\\.)*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])|(\s+)|([^\s"{}[\],:]+)/gy;

/** Splits text (valid or not) into tokens whose texts join back into it. */
export function jsonTokens(text: string): JsonToken[] {
  const out: JsonToken[] = [];
  TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while (TOKEN.lastIndex < text.length && (m = TOKEN.exec(text))) {
    if (m[1] !== undefined) {
      out.push({ kind: m[2] ? 'key' : 'string', text: m[1] });
      if (m[2]) out.push({ kind: 'punct', text: m[2] });
    } else if (m[3] !== undefined) out.push({ kind: 'number', text: m[3] });
    else if (m[4] !== undefined) out.push({ kind: 'literal', text: m[4] });
    else if (m[5] !== undefined) out.push({ kind: 'punct', text: m[5] });
    else if (m[6] !== undefined) out.push({ kind: 'space', text: m[6] });
    else out.push({ kind: 'other', text: m[0] });
  }
  return out;
}

export interface JsonProblem { message: string; line: number; column: number }

/** @returns null when the text parses, else what is wrong and where (1-based). */
export function jsonProblem(text: string): JsonProblem | null {
  try {
    JSON.parse(text);
    return null;
  } catch (error) {
    const raw = (error as Error).message;
    const message = raw.replace(/\s*\(line \d+ column \d+\)/, '').replace(/\s*(in JSON )?at position \d+/, '');
    const lc = /line (\d+) column (\d+)/.exec(raw);
    if (lc) return { message, line: Number(lc[1]), column: Number(lc[2]) };
    const pos = /position (\d+)/.exec(raw);
    const before = text.slice(0, pos ? Number(pos[1]) : text.length).split('\n');
    return { message, line: before.length, column: before.at(-1)!.length + 1 };
  }
}

/** Settings text as an object (empty text is `{}`); null when it does not parse to one. */
function settingsObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.trim() || '{}');
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Model ids under `models` in settings text; none when it does not parse. */
export function modelIds(text: string): Set<string> {
  const models = settingsObject(text)?.['models'];
  return new Set(isRecord(models) ? Object.keys(models) : []);
}

/** Adds `models[id] = {}` to valid settings text, keeping the rest; null when the text is not an object. */
export function withModel(text: string, id: string): string | null {
  const value = settingsObject(text);
  if (!value) return null;
  const models = { ...(isRecord(value['models']) ? value['models'] : {}) };
  models[id] ??= {};
  return JSON.stringify({ ...value, models }, null, 2);
}

/** Removes `models[id]` from valid settings text, and `models` when it empties; null when the text is not an object. */
export function withoutModel(text: string, id: string): string | null {
  const value = settingsObject(text);
  if (!value) return null;
  const { models: raw, ...rest } = value;
  const models = { ...(isRecord(raw) ? raw : {}) };
  delete models[id];
  const next = Object.keys(models).length > 0 ? { ...rest, models } : rest;
  return Object.keys(next).length > 0 ? JSON.stringify(next, null, 2) : '';
}

/** A key's text without its quotes (as typed, when it is not valid JSON yet). */
function keyText(token: string): string {
  try {
    return JSON.parse(token) as string;
  } catch {
    return token.replace(/^"|"$/g, '');
  }
}

/**
 * For each line of the text (valid or not), the path of keys to the first key written on it, as
 * `["models", "<id>", "contextWindow"]`; null for a line without a key. An array item counts as
 * `[]` in the path.
 */
export function linePaths(text: string): Array<string[] | null> {
  const out: Array<string[] | null> = [null];
  const stack: string[] = [];
  let pending: string | null = null;
  for (const t of jsonTokens(text)) {
    if (t.kind === 'space') {
      for (let i = 0; i < t.text.split('\n').length - 1; i++) out.push(null);
    } else if (t.kind === 'key') {
      pending = keyText(t.text);
      // stack[0] is the top-level object itself.
      out[out.length - 1] ??= [...stack.slice(1), pending];
    } else if (t.text === '{' || t.text === '[') {
      stack.push(pending ?? '[]');
      pending = null;
    } else if (t.text === '}' || t.text === ']') {
      stack.pop();
      pending = null;
    } else if (t.kind !== 'punct') pending = null;
  }
  return out;
}
