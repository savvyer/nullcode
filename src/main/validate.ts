/**
 * Validators for IPC arguments. The renderer is untrusted: every bridge call passes its argument
 * through a `Check` before any work. A check returns the typed value or throws `AppFailure`
 * with code `invalid-argument`.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CODEMODES, IDLE_STOP_CHOICES, LANGUAGES, MODEL_REF, THEMES, type AgentSettings, type SettingsPatch } from '../shared/api.ts';
import { AppFailure } from '../shared/errors.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../shared/pi-types.ts';
import { MAX_SUBAGENT_DEPTH } from '../shared/subagents.ts';

/** Validates an unknown value and returns it typed. */
export type Check<T> = (value: unknown, name: string) => T;

function bad(name: string, expected: string): never {
  throw new AppFailure('invalid-argument', `${name} must be ${expected}`);
}

/** A string with length bounds; optionally matching a pattern. */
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

/** A boolean. */
export const bool: Check<boolean> = (value, name) => (typeof value === 'boolean' ? value : bad(name, 'a boolean'));

/** An integer within bounds. */
export function int(min: number, max: number): Check<number> {
  return (value, name) => (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : bad(name, `an integer in ${min}..${max}`));
}

/** A finite number within bounds. */
export function num(min: number, max: number): Check<number> {
  return (value, name) => (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : bad(name, `a number in ${min}..${max}`));
}

/** One of a fixed set of strings. */
export function oneOf<const T extends readonly string[]>(values: T): Check<T[number]> {
  return (value, name) => (typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T[number]) : bad(name, `one of ${values.join(', ')}`));
}

/** One of a fixed set of integers. */
export function intOf(values: readonly number[]): Check<number> {
  return (value, name) => (typeof value === 'number' && values.includes(value) ? value : bad(name, `one of ${values.join(', ')}`));
}

/** An array of bounded length. */
export function arrayOf<T>(item: Check<T>, maxLength: number): Check<T[]> {
  return (value, name) => {
    if (!Array.isArray(value) || value.length > maxLength) bad(name, `an array of at most ${maxLength} items`);
    return value.map((v, i) => item(v, `${name}[${i}]`));
  };
}

/** A value or null. */
export function nullable<T>(check: Check<T>): Check<T | null> {
  return (value, name) => (value === null ? null : check(value, name));
}

/** Optional field: undefined passes through. */
export function optional<T>(check: Check<T>): Check<T | undefined> {
  return (value, name) => (value === undefined ? undefined : check(value, name));
}

type Shape = Record<string, Check<unknown>>;
type Out<S extends Shape> = { [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]> } & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined>;
};

/** A plain object with exactly the listed keys (unknown keys are rejected). */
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

/**
 * A plain object discriminated by one string field: the field's value picks the check.
 * @param key Discriminant field.
 * @param checks Check per discriminant value (each also checks the field itself).
 */
export function variant<C extends Record<string, Check<unknown>>>(key: string, checks: C): Check<ReturnType<C[keyof C]>> {
  return (value, name) => {
    const tag = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    const check = typeof tag === 'string' && Object.hasOwn(checks, tag) ? checks[tag] : undefined;
    if (!check) bad(`${name}.${key}`, `one of ${Object.keys(checks).join(', ')}`);
    return check(value, name) as ReturnType<C[keyof C]>;
  };
}

/** A check per field of `T`. */
export type FieldChecks<T> = { [K in keyof T]-?: Check<T[K]> };

/**
 * A patch of `T`: an object with any subset of the checked fields (unknown keys are rejected).
 * @param fields Check per field.
 */
export function patchOf<T>(fields: FieldChecks<T>): Check<Partial<T>> {
  const shape: Shape = {};
  for (const [key, check] of Object.entries(fields)) shape[key] = optional(check as Check<unknown>);
  return obj(shape) as Check<Partial<T>>;
}

/**
 * Reads a hand-editable stored object leniently: valid fields are kept, invalid and unknown ones dropped.
 * @param fields Check per field.
 * @param value Parsed JSON.
 * @returns The valid fields.
 */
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

/** No argument: `undefined` or an empty object. */
export const none: Check<undefined> = (value, name) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) return undefined;
  return bad(name, 'empty');
};

/** pi session id (UUID, as pi creates them; v7 in practice). */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** pi entry id (8 hex characters). */
export const ENTRY_ID = /^[0-9a-f]{8}$/;

/** A pi session id. */
export const sessionId = str({ max: 36, pattern: SESSION_ID });
/** A pi entry id. */
export const entryId = str({ max: 8, pattern: ENTRY_ID });
/** A pi thinking level. */
export const thinkingLevel: Check<ThinkingLevel> = oneOf(THINKING_LEVELS);
/** An absolute path (existence and containment are checked by the handler). */
export const absPath: Check<string> = (value, name) => {
  const p = str({ min: 1, max: 4096 })(value, name);
  return path.isAbsolute(p) ? p : bad(name, 'an absolute path');
};
/** A model reference `provider/id`. */
export const modelRef = str({ min: 3, max: 241, pattern: MODEL_REF });
/** A shell for pi's `bash` tool: empty (pi's default) or an existing absolute file. */
export const shellPath: Check<string> = (value, name) => {
  const p = str({ max: 4096, trim: true })(value, name);
  return p === '' || (path.isAbsolute(p) && existsSync(p)) ? p : bad(name, 'empty or an existing absolute file');
};

/** The app settings `settings.set` changes. */
export const SETTINGS_FIELDS: FieldChecks<SettingsPatch> = {
  language: oneOf(LANGUAGES),
  theme: oneOf(THEMES),
  defaultModel: modelRef,
  defaultEffort: thinkingLevel,
  idleStopMinutes: intOf(IDLE_STOP_CHOICES),
};

/** Agent settings, for `agentSettings.set` and for loading the app settings file. */
export const AGENT_FIELDS: FieldChecks<AgentSettings> = {
  compactionEnabled: bool,
  keepRecentTokens: int(0, 10_000_000),
  reserveTokens: int(0, 10_000_000),
  retryEnabled: bool,
  maxRetries: int(0, 50),
  baseDelayMs: int(0, 600_000),
  shellPath,
  skillCommands: bool,
  codemode: oneOf(CODEMODES),
  subagentDepth: int(0, MAX_SUBAGENT_DEPTH),
  webTools: bool,
  browserTools: bool,
};
