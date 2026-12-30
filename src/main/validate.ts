/**
 * The renderer is untrusted: every bridge call passes its argument through a `Check` before any
 * work. A check returns the typed value or throws `AppFailure` with code `invalid-argument`.
 */
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { IDLE_STOP_CHOICES, LANGUAGES, MODEL_REF, THEMES, type AgentSettings, type SettingsPatch } from '../shared/api.ts';
import { AppFailure, type AppError } from '../shared/errors.ts';
import { isRecord } from '../shared/guards.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../shared/pi-types.ts';
import { DICTATION_KEY, SPEECH_LANGUAGE_CHOICES } from '../shared/speech.ts';
import { MAX_SUBAGENT_DEPTH } from '../shared/subagents.ts';

export type Check<T> = (value: unknown, name: string) => T;

function bad(name: string, expected: string, detail?: AppError['detail']): never {
  throw new AppFailure('invalid-argument', `${name} must be ${expected}`, detail);
}

export function str(options: { min?: number; max: number; pattern?: RegExp; trim?: boolean }): Check<string> {
  return (value, name) => {
    if (typeof value !== 'string') bad(name, 'a string');
    const text = options.trim ? value.trim() : value;
    if (text.length < (options.min ?? 0) || text.length > options.max) bad(name, `${options.min ?? 0}..${options.max} characters`);
    if (text.includes('\0')) bad(name, 'free of NUL characters');
    if (options.pattern && !options.pattern.test(text)) bad(name, `matching ${options.pattern}`);
    return text;
  };
}

export const bool: Check<boolean> = (value, name) => (typeof value === 'boolean' ? value : bad(name, 'a boolean'));

/** The failure's `detail` has the range, for Settings to name it. */
export function int(min: number, max: number): Check<number> {
  return (value, name) => (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : bad(name, `an integer in ${min}..${max}`, { min, max }));
}

export function num(min: number, max: number): Check<number> {
  return (value, name) => (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : bad(name, `a number in ${min}..${max}`));
}

export function oneOf<const T extends readonly string[]>(values: T): Check<T[number]> {
  return (value, name) => (typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T[number]) : bad(name, `one of ${values.join(', ')}`));
}

export function intOf(values: readonly number[]): Check<number> {
  return (value, name) => (typeof value === 'number' && values.includes(value) ? value : bad(name, `one of ${values.join(', ')}`));
}

export function arrayOf<T>(item: Check<T>, maxLength: number): Check<T[]> {
  return (value, name) => {
    if (!Array.isArray(value) || value.length > maxLength) bad(name, `an array of at most ${maxLength} items`);
    return value.map((v, i) => item(v, `${name}[${i}]`));
  };
}

/** Any JSON object of at most `maxBytes` serialized; its content is the caller's to check. */
export function jsonObject(maxBytes: number): Check<Record<string, unknown>> {
  return (value, name) => {
    if (!isRecord(value)) bad(name, 'a JSON object');
    let text: string;
    try {
      text = JSON.stringify(value);
    } catch {
      return bad(name, 'a JSON object');
    }
    if (Buffer.byteLength(text) > maxBytes) bad(name, `at most ${maxBytes} bytes as JSON`);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

export function bytes(max: number): Check<Uint8Array> {
  return (value, name) => {
    if (!(value instanceof Uint8Array) || value.byteLength > max) bad(name, `at most ${max} bytes`);
    return value;
  };
}

export function nullable<T>(check: Check<T>): Check<T | null> {
  return (value, name) => (value === null ? null : check(value, name));
}

export function optional<T>(check: Check<T>): Check<T | undefined> {
  return (value, name) => (value === undefined ? undefined : check(value, name));
}

type Shape = Record<string, Check<unknown>>;
type Out<S extends Shape> = { [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]> } & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined>;
};

export function obj<S extends Shape>(shape: S): Check<Out<S>> {
  return (value, name) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) bad(name, 'an object');
    const input = value as Record<string, unknown>;
    for (const key of Object.keys(input)) if (!(key in shape)) bad(`${name}.${key}`, 'absent (unknown field)');
    const out: Record<string, unknown> = {};
    for (const [key, check] of Object.entries(shape)) {
      const result = check(input[key], `${name}.${key}`);
      if (result !== undefined) out[key] = result;
    }
    return out as Out<S>;
  };
}

/** @param checks Check per discriminant value (each also checks the field itself). */
export function variant<C extends Record<string, Check<unknown>>>(key: string, checks: C): Check<ReturnType<C[keyof C]>> {
  return (value, name) => {
    const tag = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    const check = typeof tag === 'string' && Object.hasOwn(checks, tag) ? checks[tag] : undefined;
    if (!check) bad(`${name}.${key}`, `one of ${Object.keys(checks).join(', ')}`);
    return check(value, name) as ReturnType<C[keyof C]>;
  };
}

export type FieldChecks<T> = { [K in keyof T]-?: Check<T[K]> };

export function patchOf<T>(fields: FieldChecks<T>): Check<Partial<T>> {
  const shape: Shape = {};
  for (const [key, check] of Object.entries(fields)) shape[key] = optional(check as Check<unknown>);
  return obj(shape) as Check<Partial<T>>;
}

/** Reads a hand-editable stored object leniently: valid fields are kept, invalid and unknown ones dropped. */
export function validFields<T>(fields: FieldChecks<T>, value: unknown): Partial<T> {
  const out: Partial<T> = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return out;
  for (const key of Object.keys(fields) as Array<keyof T & string>) {
    const raw = (value as Record<string, unknown>)[key];
    if (raw === undefined) continue;
    try {
      out[key] = fields[key](raw, key);
    } catch {
      // A check throws only `invalid-argument`: the field keeps its default.
    }
  }
  return out;
}

export const none: Check<undefined> = (value, name) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return undefined;
  return bad(name, 'empty');
};

/** pi session id (UUID, as pi creates them; v7 in practice). */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ENTRY_ID = /^[0-9a-f]{8}$/;

export const sessionId = str({ max: 36, pattern: SESSION_ID });
export const entryId = str({ max: 8, pattern: ENTRY_ID });
export const thinkingLevel: Check<ThinkingLevel> = oneOf(THINKING_LEVELS);
/** An absolute path (existence and containment are checked by the handler). */
export const absPath: Check<string> = (value, name) => {
  const p = str({ min: 1, max: 4096 })(value, name);
  return path.isAbsolute(p) ? p : bad(name, 'an absolute path');
};
export const modelRef = str({ min: 3, max: 241, pattern: MODEL_REF });
function isProgram(file: string): boolean {
  try {
    // On Windows, which has no such permission, any file passes.
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A shell for pi's `bash` tool: empty (pi's default) or the absolute path of a program. */
export const shellPath: Check<string> = (value, name) => {
  const p = str({ max: 4096, trim: true })(value, name);
  return p === '' || (path.isAbsolute(p) && isProgram(p)) ? p : bad(name, 'empty or the absolute path of an executable file');
};

export const SETTINGS_FIELDS: FieldChecks<SettingsPatch> = {
  language: oneOf(LANGUAGES),
  theme: oneOf(THEMES),
  defaultModel: modelRef,
  defaultEffort: thinkingLevel,
  idleStopMinutes: intOf(IDLE_STOP_CHOICES),
  speechLanguage: oneOf(SPEECH_LANGUAGE_CHOICES),
  microphone: nullable(obj({ id: str({ min: 1, max: 256 }), name: str({ max: 256 }) })),
  dictationKey: (value, name) => (value === '' ? '' : str({ max: 16, pattern: DICTATION_KEY })(value, name)),
};

export const AGENT_FIELDS: FieldChecks<AgentSettings> = {
  compactionEnabled: bool,
  keepRecentTokens: int(0, 10_000_000),
  reserveTokens: int(0, 10_000_000),
  retryEnabled: bool,
  maxRetries: int(0, 50),
  baseDelayMs: int(0, 600_000),
  shellPath,
  skillCommands: bool,
  subagentDepth: int(0, MAX_SUBAGENT_DEPTH),
  webTools: bool,
  browserTools: bool,
  sandboxGithub: bool,
};
