/**
 * IPC contract between the main process, the preload bridge and the renderer.
 * Every channel the preload may use is declared here; the main process only answers senders
 * loaded from `APP_ORIGIN`. Call and event types live in src/shared/api.ts.
 */
import type { BridgeCalls, CallName, EventName } from './api.ts';

/** Custom scheme that serves the renderer bundle; it gives the page a real origin instead of file://. */
export const APP_SCHEME = 'nullcode';
/** Host part of every renderer URL (`nullcode://app/...`). */
export const APP_HOST = 'app';
/** Origin of the renderer page; the only origin the main process trusts. */
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
/** Entry page of the renderer. */
export const APP_ENTRY_URL = `${APP_ORIGIN}/index.html`;

/** Fixed IPC channel names. `invoke` channels return a value; `send` channels are one-way. */
export const IPC = {
  /** send: the renderer has mounted its first view; payload `ReadyPayload`. */
  ready: 'nullcode:ready',
  /** main → renderer: `{ name: EventName, payload }` (src/shared/api.ts `EventMap`). */
  event: 'nullcode:event',
} as const;

/** Every bridge call; each has its own invoke channel (`callChannel`). */
export const CALL_NAMES = [
  'system.info',
  'system.revealDataFolder',
  'system.openExternal',
  'updates.check',
  'clipboard.writeText',
  'sessions.list',
  'sessions.search',
  'sessions.open',
  'sessions.create',
  'sessions.createChat',
  'sessions.close',
  'sessions.rename',
  'sessions.delete',
  'sessions.fork',
  'sessions.entries',
  'turn.prompt',
  'turn.abort',
  'turn.compact',
  'turn.setModel',
  'turn.setEffort',
  'turn.state',
  'turn.stats',
  'turn.commands',
  'turn.respondUi',
  'models.list',
  'models.refresh',
  'secrets.status',
  'secrets.set',
  'secrets.remove',
  'settings.get',
  'settings.set',
  'agentSettings.get',
  'agentSettings.set',
  'agentSettings.reset',
  'projects.pick',
  'projects.setTrust',
  'projects.git',
  'files.list',
  'files.pickAttachments',
  'files.discardAttachment',
  'checkpoints.list',
  'checkpoints.revert',
  'checkpoints.content',
  'subagents.list',
  'subagents.stop',
  'subagents.send',
  'subagents.entries',
  'tasks.list',
  'browser.state',
  'browser.openTab',
  'browser.closeTab',
  'browser.selectTab',
  'browser.navigate',
  'browser.setView',
  'browser.emulate',
  'browser.pick',
  'browser.dialog',
  'browser.removeMocks',
  'browser.openExternal',
  'browser.devtools',
  'browser.clearData',
  'browser.discardElement',
] as const satisfies readonly CallName[];

/** Compile-time check that `CALL_NAMES` lists every `CallMap` key. */
type MissingCalls = Exclude<CallName, (typeof CALL_NAMES)[number]>;
export const CALL_NAMES_COMPLETE: [MissingCalls] extends [never] ? true : MissingCalls = true;

/** Every event name, for the preload's subscription filter. */
export const EVENT_NAMES = ['pi.event', 'session.status', 'session.state', 'session.stats', 'session.replaced', 'pi.crashed', 'sessions.changed', 'catalog.updated', 'browser.state', 'browser.picked'] as const satisfies readonly EventName[];
type MissingEvents = Exclude<EventName, (typeof EVENT_NAMES)[number]>;
export const EVENT_NAMES_COMPLETE: [MissingEvents] extends [never] ? true : MissingEvents = true;

/**
 * Invoke channel of a call: `sessions.createChat` → `nullcode:sessions-create-chat`.
 * @param name Call name.
 * @returns Channel name.
 */
export function callChannel(name: CallName): string {
  return `nullcode:${name.replace(/\./g, '-').replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
}

/** Sent with `IPC.ready`: what the renderer rendered, so smoke mode can check the bridge round trip. */
export interface ReadyPayload {
  /** Page title after the first render with app data loaded (contains the app name). */
  heading: string;
  /** Milliseconds from navigation start to the ready call (`performance.now()`). */
  elapsedMs: number;
}

/** API exposed on `window.nullcode` by the preload script. */
export interface NullcodeBridge extends BridgeCalls {
  /** Signals that the first view is mounted. Call once. */
  ready(payload: ReadyPayload): void;
}
