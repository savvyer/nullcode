/**
 * App settings (`<userData>/settings.json`: language, theme, defaults, trust, idle timeout of pi processes) and the pi settings writer (`<agent dir>/settings.json`).
 *
 * The app file is the source of truth for everything the UI edits, including the Agent section.
 * `piSettingsPatch` renders the pi keys nullcode manages; `writePiSettings` merges them into pi's
 * file, keeping keys pi or the user wrote. pi reads its settings.json only when a runtime is
 * created (startup, new_session, switch_session, fork, clone), so after a
 * change the owner restarts idle pi processes and restarts busy ones once they settle.
 */
import { AGENT_DEFAULTS, DEFAULT_EFFORT, DEFAULT_IDLE_STOP_MINUTES, DEFAULT_MODEL, modelRef, OPENCODE_GO, parseModelRef, type AgentSettings, type AppSettings, type Language, type SettingsPatch } from '../shared/api.ts';
import { defaultDictationKey } from '../shared/speech.ts';
import { Emitter } from '../shared/emitter.ts';
import { isRecord, pathKey, readJson, writeFileAtomic } from './fs-util.ts';
import { AGENT_FIELDS, SETTINGS_FIELDS, validFields } from './validate.ts';

interface StoredSettings extends AppSettings {
  version: 1;
  /** Agent values that differ from `AGENT_DEFAULTS`. */
  agent: Partial<AgentSettings>;
}

/** A part of the settings that changed; `SessionService` decides what each part needs (sync, restart, idle timer). */
export type SettingsPart = keyof SettingsPatch | 'agent' | 'trust';

export class AppSettingsStore extends Emitter<{ changed: { parts: SettingsPart[] } }> {
  readonly #file: string;
  #data: StoredSettings;

  constructor(file: string, language: Language) {
    super();
    this.#file = file;
    this.#data = { version: 1, language, theme: 'system', defaultModel: DEFAULT_MODEL, defaultEffort: DEFAULT_EFFORT, trust: {}, idleStopMinutes: DEFAULT_IDLE_STOP_MINUTES, speechLanguage: 'auto', microphone: null, dictationKey: defaultDictationKey(process.platform), agent: {} };
  }

  /** Invalid fields keep their defaults. */
  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    if (!isRecord(raw)) return;
    const d = this.#data;
    // Files written before other providers existed hold a bare OpenCode Go id.
    if (typeof raw['defaultModel'] === 'string' && !raw['defaultModel'].includes('/')) raw['defaultModel'] = modelRef(OPENCODE_GO, raw['defaultModel']);
    Object.assign(d, validFields(SETTINGS_FIELDS, raw));
    if (isRecord(raw['trust'])) {
      d.trust = Object.fromEntries(Object.entries(raw['trust']).filter((e): e is [string, 'trusted' | 'denied'] => e[1] === 'trusted' || e[1] === 'denied'));
    }
    d.agent = validFields(AGENT_FIELDS, raw['agent']);
  }

  get(): AppSettings {
    const { language, theme, defaultModel, defaultEffort, trust, idleStopMinutes, speechLanguage, microphone, dictationKey } = this.#data;
    return { language, theme, defaultModel, defaultEffort, trust: { ...trust }, idleStopMinutes, speechLanguage, microphone, dictationKey };
  }

  agent(): AgentSettings {
    return { ...AGENT_DEFAULTS, ...this.#data.agent };
  }

  async update(patch: SettingsPatch): Promise<AppSettings> {
    const parts = (Object.keys(patch) as Array<keyof SettingsPatch>).filter((key) => patch[key] !== undefined && patch[key] !== this.#data[key]);
    Object.assign(this.#data, patch);
    await this.#save(parts);
    return this.get();
  }

  async updateAgent(patch: Partial<AgentSettings> | null): Promise<AgentSettings> {
    const before = JSON.stringify(this.agent());
    const next: Partial<AgentSettings> = patch === null ? {} : { ...this.#data.agent, ...patch };
    for (const key of Object.keys(next) as Array<keyof AgentSettings>) if (next[key] === AGENT_DEFAULTS[key]) delete next[key];
    this.#data.agent = next;
    await this.#save(JSON.stringify(this.agent()) === before ? [] : ['agent']);
    return this.agent();
  }

  trustOf(folder: string): 'trusted' | 'denied' | undefined {
    return this.#data.trust[pathKey(folder)];
  }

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
 * @param detectedShell Git Bash path on Windows when the user set no shell, else null.
 * @returns Keys to merge into pi's settings.json; `undefined` means remove it.
 */
export function piSettingsPatch(app: Pick<AppSettings, 'defaultModel'>, agent: AgentSettings, detectedShell: string | null): Record<string, unknown> {
  const model = parseModelRef(app.defaultModel);
  return {
    defaultProvider: model.provider,
    defaultModel: model.id,
    // With a default, pi would put a session at it whenever its model changes; every start names the effort itself (`--model`).
    defaultThinkingLevel: undefined,
    compaction: { enabled: agent.compactionEnabled, keepRecentTokens: agent.keepRecentTokens, reserveTokens: agent.reserveTokens },
    retry: { enabled: agent.retryEnabled, maxRetries: agent.maxRetries, baseDelayMs: agent.baseDelayMs },
    // Every queued message goes in after the current step, not one per step.
    steeringMode: 'all',
    shellPath: agent.shellPath || detectedShell || undefined,
    enableSkillCommands: agent.skillCommands,
    // Declared tools stay declared; the other tools are named in the codemode section.
    codemode: { mode: 'on' },
    // Skills shared with other agents stay out; a project's own and those in the agent dir load.
    skills: ['!~/.agents/skills/**'],
    // Privacy: no analytics.
    enableAnalytics: false,
  };
}

/** Objects merge one level deep, `undefined` removes a key. */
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
