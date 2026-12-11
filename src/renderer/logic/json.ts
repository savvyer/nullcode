/** JSON for the settings editor: tokens to highlight and parse errors with a line and column. */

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

/** Adds `models[id] = {}` to valid settings text, keeping the rest; null when the text is not an object. */
export function withModel(text: string, id: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text.trim() || '{}');
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const root = value as { models?: Record<string, unknown> };
  root.models = { ...(typeof root.models === 'object' && root.models !== null ? root.models : {}) };
  root.models[id] ??= {};
  return JSON.stringify(root, null, 2);
}
