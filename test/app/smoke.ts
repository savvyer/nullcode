import type { WebContents } from 'electron';
import { DEFAULT_MODEL, KEY_OWNERS } from '../../src/shared/api.ts';
import { APP_ORIGIN, type ReadyPayload } from '../../src/shared/ipc.ts';

export interface AppFacts {
  name: string;
  version: string;
  platform: string;
  versions: { electron: string; chrome: string; node: string };
}

/** How long smoke mode waits for the renderer ready signal. */
export const SMOKE_TIMEOUT_MS = 20_000;

interface PageProbe {
  href: string;
  require: string;
  process: string;
  bridgeKeys: string[];
  inlineScriptRan: boolean;
  windowOpenBlocked: boolean;
  heading: string;
  ui: { sidebar: boolean; newSession: boolean; search: boolean; composer: boolean; send: boolean; pickers: number; firstRun: boolean; settingsLink: boolean };
  calls: {
    sessions: { ok: boolean; sessions?: number; projects?: number; error?: string };
    models: { ok: boolean; count?: number; source?: string; hasDefault?: boolean; error?: string };
    secrets: { ok: boolean; backend?: string; providers?: string[]; configured?: boolean; error?: string };
    invalid: { ok: boolean; code?: string };
    unknownRejected: boolean;
    noFolder: { ok: boolean; model?: string; error?: string };
    /** Prompt without a key; null when a provider has a key (no request is sent then). */
    prompt: { code?: string } | null;
    /** `clipboard.writeText` through the bridge (the page itself has no clipboard permission). */
    clipboard: { ok: boolean; error?: string };
    openRejected: string | null;
    /** The packaged speech model, on a second of silence. */
    speech: { text?: string; error?: string };
  };
}

/** Runs in the page's main world and must stay self-contained. */
const probeSource = (promptCheck: boolean, clipText: string) => `(async () => {
  const marker = '__nullcodeInlineProbe';
  const script = document.createElement('script');
  script.textContent = 'window.' + marker + ' = true';
  document.head.append(script);
  script.remove();
  const text = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent ?? '').join('|');
  const ui = {
    sidebar: !!document.querySelector('aside.side .sess-list'),
    newSession: /Новая сессия|New session/.test(text('.side-acts .side-act')),
    search: /Поиск|Search/.test(text('.side-acts .side-act')),
    composer: !!document.querySelector('.composer textarea#prompt'),
    send: !!document.querySelector('.composer .send'),
    pickers: document.querySelectorAll('.c-below .pick, .c-below .ctx').length,
    firstRun: !!document.querySelector('.empty .first-run'),
    settingsLink: !!document.querySelector('.side-top .side-settings'),
  };
  const nc = window.nullcode;
  const err = (r) => (r.ok ? undefined : r.error.code + ': ' + r.error.message);
  const sessions = await nc.call('sessions.list');
  const models = await nc.call('models.list');
  const secrets = await nc.call('secrets.status');
  const invalid = await nc.call('sessions.open', { sessionId: '../../etc/passwd' });
  let unknownRejected = false;
  try { await nc.call('no.such.call'); } catch { unknownRejected = true; }
  const noFolder = await nc.call('sessions.createNoFolder', {});
  const clip = await nc.call('clipboard.writeText', { text: ${JSON.stringify(clipText)} });
  const open = await nc.call('system.openExternal', { url: 'javascript:alert(1)' });
  const started = await nc.call('speech.start', { guess: 'en' });
  const pushed = started.ok ? await nc.call('speech.push', { audio: new Uint8Array(64000) }) : started;
  const heard = pushed.ok ? await nc.call('speech.finish') : pushed;
  let prompt = null;
  if (${promptCheck} && noFolder.ok) {
    const r = await nc.call('turn.prompt', { sessionId: noFolder.value.sessionId, text: 'hello' });
    prompt = { code: r.ok ? 'accepted' : r.error.code };
  }
  const calls = {
    sessions: sessions.ok ? { ok: true, sessions: sessions.value.sessions.length, projects: sessions.value.projects.length } : { ok: false, error: err(sessions) },
    models: models.ok ? { ok: true, count: models.value.models.length, source: models.value.source, hasDefault: models.value.models.some((m) => m.ref === ${JSON.stringify(DEFAULT_MODEL)}) } : { ok: false, error: err(models) },
    secrets: secrets.ok ? { ok: true, backend: secrets.value.backend, providers: secrets.value.providers.map((p) => p.id), configured: secrets.value.providers.some((p) => p.configured) } : { ok: false, error: err(secrets) },
    invalid: invalid.ok ? { ok: true } : { ok: false, code: invalid.error.code },
    unknownRejected,
    noFolder: noFolder.ok ? { ok: true, model: noFolder.value.state.model && noFolder.value.state.model.provider + '/' + noFolder.value.state.model.id } : { ok: false, error: err(noFolder) },
    prompt,
    clipboard: clip.ok ? { ok: true } : { ok: false, error: err(clip) },
    openRejected: open.ok ? null : open.error.code,
    speech: heard.ok ? { text: heard.value.text } : { error: err(heard) },
  };
  return {
    ui,
    calls,
    href: location.href,
    require: typeof require,
    process: typeof process,
    bridgeKeys: Object.keys(window.nullcode ?? {}).sort(),
    inlineScriptRan: window[marker] === true,
    windowOpenBlocked: window.open('https://example.com/') === null,
    heading: document.title,
  };
})()`;

export async function runSmokeChecks(contents: WebContents, payload: ReadyPayload, info: AppFacts, options: { keyConfigured: boolean; clipboard: { read(): Promise<string>; write(text: string): Promise<void> }; piProcesses: () => number }): Promise<string> {
  const saved = await options.clipboard.read();
  const marker = `nullcode smoke ${Math.random().toString(36).slice(2)}`;
  let probe: PageProbe;
  let copied: string;
  try {
    probe = (await contents.executeJavaScript(probeSource(!options.keyConfigured, marker))) as PageProbe;
  } finally {
    copied = await options.clipboard.read();
    await options.clipboard.write(saved);
  }
  const failures: string[] = [];
  if (!probe.href.startsWith(`${APP_ORIGIN}/`)) failures.push(`page origin is ${probe.href}`);
  if (probe.require !== 'undefined') failures.push('require is visible in the page');
  if (probe.process !== 'undefined') failures.push('process is visible in the page');
  if (probe.bridgeKeys.join(',') !== 'call,on,ready') failures.push(`bridge keys are ${probe.bridgeKeys.join(',')}`);
  const { calls } = probe;
  if (!calls.sessions.ok) failures.push(`sessions.list failed: ${calls.sessions.error}`);
  if (!calls.models.ok) failures.push(`models.list failed: ${calls.models.error}`);
  else if (!calls.models.count || !calls.models.hasDefault) failures.push(`models.list has ${calls.models.count} models, default present: ${calls.models.hasDefault}`);
  if (!calls.secrets.ok) failures.push(`secrets.status failed: ${calls.secrets.error}`);
  else if (calls.secrets.providers?.join(',') !== KEY_OWNERS.map((p) => p.id).join(',')) failures.push(`secrets.status lists ${calls.secrets.providers?.join(',')}`);
  if (calls.invalid.ok || calls.invalid.code !== 'invalid-argument') failures.push(`a malformed session id gave ${calls.invalid.code ?? 'success'}`);
  if (!calls.unknownRejected) failures.push('an unknown call name was not rejected');
  if (!calls.noFolder.ok) failures.push(`sessions.createNoFolder failed: ${calls.noFolder.error}`);
  else if (calls.noFolder.model !== DEFAULT_MODEL) failures.push(`a new session without a folder runs ${calls.noFolder.model}`);
  if (calls.prompt && calls.prompt.code !== 'no-api-key') failures.push(`a prompt without a key gave ${calls.prompt.code}`);
  if (!calls.clipboard.ok) failures.push(`clipboard.writeText failed: ${calls.clipboard.error}`);
  else if (copied !== marker) failures.push(`the clipboard holds "${copied.slice(0, 40)}" after clipboard.writeText`);
  if (calls.openRejected !== 'invalid-argument') failures.push(`openExternal of a javascript: URL gave ${calls.openRejected ?? 'success'}`);
  if (calls.speech.text !== '') failures.push(`voice input gave ${calls.speech.error ?? `"${calls.speech.text}" for silence`}`);
  if (probe.inlineScriptRan) failures.push('CSP allowed an inline script');
  if (!probe.windowOpenBlocked) failures.push('window.open was allowed');
  if (!payload.heading.includes(info.name)) failures.push(`ready heading "${payload.heading}" lacks the app name`);
  if (probe.heading !== payload.heading) failures.push(`page title "${probe.heading}" differs from ready heading`);
  const { ui } = probe;
  if (!ui.sidebar || !ui.newSession || !ui.search || !ui.settingsLink) failures.push(`sidebar incomplete: ${JSON.stringify(ui)}`);
  if (!ui.composer || !ui.send || ui.pickers < 3) failures.push(`composer incomplete: ${JSON.stringify(ui)}`);
  if (!options.keyConfigured && !ui.firstRun) failures.push('no first-run key prompt without a key');
  // pi runs as a utility process named pi, not as a copy of the main executable.
  if (calls.noFolder.ok && options.piProcesses() === 0) failures.push('no utility process named pi runs');
  if (failures.length > 0) throw new Error(failures.join('; '));
  return `${info.name} ${info.version} ${info.platform} electron ${info.versions.electron}: renderer ready in ${Math.round(payload.elapsedMs)} ms, "${payload.heading}"; UI: sidebar, composer, ${ui.pickers} pickers${ui.firstRun ? ', first-run key prompt' : ''}; bridge: ${calls.sessions.sessions} sessions, ${calls.models.count} models (${calls.models.source}), keys backend ${calls.secrets.backend}; pi without a folder ${calls.noFolder.model}, keyless prompt: ${calls.prompt?.code ?? 'skipped (key present)'}, clipboard ok, openExternal check ok`;
}
