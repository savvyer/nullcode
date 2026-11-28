/**
 * App settings (`<userData>/settings.json`: language, defaults, projects, trust, idle timeout of pi processes) and the pi settings writer (`<agent dir>/settings.json`).
 *
 * The app file is the source of truth for everything the UI edits, including the Agent section.
 * `piSettingsPatch` renders the pi keys nullcode manages; `writePiSettings` merges them into pi's
 * file, keeping keys pi or the user wrote. pi reads its settings.json only when a runtime is
 * created (startup, new_session, switch_session, fork, clone; src/main/pi/pi-rpc.md §10), so after a
 * change the owner restarts idle pi processes and restarts busy ones once they settle.
 */
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_DEFAULTS, DEFAULT_EFFORT, DEFAULT_IDLE_STOP_MINUTES, DEFAULT_MODEL, modelRef, parseModelRef, type AgentSettings, type AppSettings, type Language, type SettingsPatch } from '../shared/api.ts';
import { Emitter } from '../shared/emitter.ts';
import { isRecord, pathKey, readJson, writeFileAtomic } from './fs-util.ts';
import { AGENT_FIELDS, SETTINGS_FIELDS, validFields } from './validate.ts';

/** What the app file stores. */
interface StoredSettings extends AppSettings {
  version: 1;
  /** Agent values that differ from `AGENT_DEFAULTS`. */
  agent: Partial<AgentSettings>;
}

/** A part of the settings that changed; `SessionService` decides what each part needs (sync, restart, idle timer). */
export type SettingsPart = keyof SettingsPatch | 'agent' | 'trust' | 'projects';

const MAX_PROJECTS = 200;

/** Loads, validates and saves the app settings file; emits `changed` after a save that changed something. */
export class AppSettingsStore extends Emitter<{ changed: { parts: SettingsPart[] } }> {
  readonly #file: string;
  #data: StoredSettings;

  /**
   * @param file `<userData>/settings.json`.
   * @param language Initial language when the file has none (from the OS locale).
   */
  constructor(file: string, language: Language) {
    super();
    this.#file = file;
    this.#data = { version: 1, language, defaultModel: DEFAULT_MODEL, defaultEffort: DEFAULT_EFFORT, projects: [], trust: {}, idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES, agent: {} };
  }

  /** Reads the file; invalid fields keep their defaults. */
  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    if (!isRecord(raw)) return;
    const d = this.#data;
    // Files written before other providers existed hold a bare OpenCode Go id.
    if (typeof raw['defaultModel'] === 'string' && !raw['defaultModel'].includes('/')) raw['defaultModel'] = modelRef(parseModelRef(raw['defaultModel']).provider, raw['defaultModel']);
    Object.assign(d, validFields(SETTINGS_FIELDS, raw));
    if (Array.isArray(raw['projects'])) d.projects = raw['projects'].filter((p): p is string => typeof p === 'string' && path.isAbsolute(p)).slice(0, MAX_PROJECTS);
    if (isRecord(raw['trust'])) {
      d.trust = Object.fromEntries(Object.entries(raw['trust']).filter((e): e is [string, 'trusted' | 'denied'] => e[1] === 'trusted' || e[1] === 'denied'));
    }
    d.agent = validFields(AGENT_FIELDS, raw['agent']);
  }

  /** Public settings. */
  get(): AppSettings {
    const { language, defaultModel, defaultEffort, projects, trust, idleStopMinutes } = this.#data;
    return { language, defaultModel, defaultEffort, projects: [...projects], trust: { ...trust }, idleStopMinutes };
  }

  /** Effective Agent values. */
  agent(): AgentSettings {
    return { ...AGENT_DEFAULTS, ...this.#data.agent };
  }

  /**
   * Updates language and defaults.
   * @param patch Validated fields.
   * @returns The new settings.
   */
  async update(patch: SettingsPatch): Promise<AppSettings> {
    const parts = (Object.keys(patch) as Array<keyof SettingsPatch>).filter((key) => patch[key] !== undefined && patch[key] !== this.#data[key]);
    Object.assign(this.#data, patch);
    await this.#save(parts);
    return this.get();
  }

  /**
   * Updates Agent values; values equal to the defaults are stored as absent.
   * @param patch Validated fields, or null to reset everything.
   * @returns Effective Agent values.
   */
  async updateAgent(patch: Partial<AgentSettings> | null): Promise<AgentSettings> {
    const before = JSON.stringify(this.agent());
    const next: Partial<AgentSettings> = patch === null ? {} : { ...this.#data.agent, ...patch };
    for (const key of Object.keys(next) as Array<keyof AgentSettings>) if (next[key] === AGENT_DEFAULTS[key]) delete next[key];
    this.#data.agent = next;
    await this.#save(JSON.stringify(this.agent()) === before ? [] : ['agent']);
    return this.agent();
  }

  /**
   * Moves a project to the front of the known list. The folder is stored as its realpath, the
   * path pi runs in and trust decisions are keyed by, so a folder picked through a symlink is one
   * project.
   * @param folder Absolute project path.
   * @returns The path as stored.
   */
  async touchProject(folder: string): Promise<string> {
    const resolved = await realpath(folder).catch(() => path.resolve(folder));
    const key = pathKey(resolved);
    this.#data.projects = [resolved, ...this.#data.projects.filter((p) => pathKey(p) !== key)].slice(0, MAX_PROJECTS);
    await this.#save(['projects']);
    return resolved;
  }

  /**
   * Trust decision of a project.
   * @param folder Absolute project path.
   * @returns The decision or undefined.
   */
  trustOf(folder: string): 'trusted' | 'denied' | undefined {
    return this.#data.trust[pathKey(folder)];
  }

  /**
   * Records a trust decision.
   * @param folder Absolute project path.
   * @param trusted The user's answer.
   */
  async setTrust(folder: string, trusted: boolean): Promise<void> {
    const key = pathKey(folder);
    const decision = trusted ? 'trusted' : 'denied';
    const changed = this.#data.trust[key] !== decision;
    this.#data.trust[key] = decision;
    await this.#save(changed ? ['trust'] : []);
  }

  async #save(parts: SettingsPart[]): Promise<void> {
    await writeFileAtomic(this.#file, `${JSON.stringify(this.#data, null, 2)}\n`);
    if (parts.length > 0) this.emit('changed', { parts });
  }
}

/**
 * The pi settings keys nullcode manages, as a nested patch.
 * @param app App settings (default model and effort).
 * @param agent Effective Agent values.
 * @param detectedShell Git Bash path on Windows when the user set no shell, else null.
 * @returns Keys to merge into pi's settings.json; `shellPath: undefined` means remove it.
 */
export function piSettingsPatch(app: Pick<AppSettings, 'defaultModel' | 'defaultEffort'>, agent: AgentSettings, detectedShell: string | null): Record<string, unknown> {
  const model = parseModelRef(app.defaultModel);
  return {
    defaultProvider: model.provider,
    defaultModel: model.id,
    defaultThinkingLevel: app.defaultEffort,
    compaction: { enabled: agent.compactionEnabled, keepRecentTokens: agent.keepRecentTokens, reserveTokens: agent.reserveTokens },
    retry: { enabled: agent.retryEnabled, maxRetries: agent.maxRetries, baseDelayMs: agent.baseDelayMs },
    shellPath: agent.shellPath || detectedShell || undefined,
    enableSkillCommands: agent.skillCommands,
    codemode: { mode: agent.codemode === 'only' ? 'only' : 'on' },
    // Privacy: no attribution header to OpenCode, no analytics (src/main/pi/pi-rpc.md §1, §10).
    enableInstallTelemetry: false,
    enableAnalytics: false,
  };
}

/**
 * Merges a patch into pi's settings.json: objects merge one level deep, `undefined` removes a key.
 * @param file `<agent dir>/settings.json`.
 * @param patch From `piSettingsPatch`.
 * @returns Whether the file content changed.
 */
export async function writePiSettings(file: string, patch: Record<string, unknown>): Promise<boolean> {
  const current = await readJson(file);
  const base: Record<string, unknown> = isRecord(current) ? { ...current } : {};
  const before = JSON.stringify(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete base[key];
    else if (isRecord(value) && isRecord(base[key])) base[key] = { ...(base[key] as Record<string, unknown>), ...value };
    else base[key] = value;
  }
  if (JSON.stringify(base) === before) return false;
  await writeFileAtomic(file, `${JSON.stringify(base, null, 2)}\n`);
  return true;
}
