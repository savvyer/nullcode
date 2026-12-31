/**
 * Every channel the preload may use is declared here; the main process only answers senders
 * loaded from `APP_ORIGIN`.
 */
import type { BridgeCalls, CallName, EventName } from './api.ts';

/** Custom scheme that serves the renderer bundle; it gives the page a real origin instead of file://. */
export const APP_SCHEME = 'nullcode';
export const APP_HOST = 'app';
/** Origin of the renderer page; the only origin the main process trusts. */
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_ENTRY_URL = `${APP_ORIGIN}/index.html`;

export const IPC = {
  ready: 'nullcode:ready',
  event: 'nullcode:event',
} as const;

export const CALL_NAMES = [
  'system.info',
  'system.revealDataFolder',
  'system.openExternal',
  'updates.state',
  'updates.check',
  'updates.cancel',
  'updates.install',
  'clipboard.writeText',
  'sessions.list',
  'sessions.search',
  'sessions.open',
  'sessions.create',
  'sessions.createNoFolder',
  'sessions.close',
  'sessions.rename',
  'sessions.delete',
  'sessions.worktreeLoss',
  'sessions.fork',
  'sessions.entries',
  'sessions.saved',
  'turn.prompt',
  'turn.setQueueMode',
  'turn.dequeue',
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
  'models.refreshProvider',
  'llama.save',
  'llama.refresh',
  'llama.load',
  'llama.remove',
  'compatible.save',
  'compatible.settings',
  'compatible.remove',
  'secrets.status',
  'secrets.set',
  'secrets.remove',
  'mcp.list',
  'mcp.import',
  'mcp.setEnabled',
  'mcp.check',
  'mcp.remove',
  'settings.get',
  'settings.set',
  'agentSettings.get',
  'agentSettings.set',
  'agentSettings.reset',
  'projects.pick',
  'projects.commands',
  'projects.setTrust',
  'projects.git',
  'projects.openTerminal',
  'sandbox.status',
  'sandbox.reset',
  'files.list',
  'files.pickAttachments',
  'files.addAttachments',
  'files.discardAttachment',
  'speech.start',
  'speech.push',
  'speech.finish',
  'speech.cancel',
  'checkpoints.revert',
  'changes.list',
  'changes.refs',
  'changes.text',
  'changes.reveal',
  'changes.open',
  'subagents.list',
  'subagents.stop',
  'subagents.send',
  'subagents.entries',
  'processes.list',
  'processes.stop',
  'processes.output',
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

export const EVENT_NAMES = ['pi.event', 'session.status', 'session.state', 'session.stats', 'session.replaced', 'pi.crashed', 'sessions.changed', 'catalog.updated', 'updates.state', 'browser.state', 'browser.picked', 'browser.download'] as const satisfies readonly EventName[];
type MissingEvents = Exclude<EventName, (typeof EVENT_NAMES)[number]>;
export const EVENT_NAMES_COMPLETE: [MissingEvents] extends [never] ? true : MissingEvents = true;

/** `sessions.createNoFolder` → `nullcode:sessions-create-no-folder`. */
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

export interface NullcodeBridge extends BridgeCalls {
  /** Signals that the first view is mounted. Call once. */
  ready(payload: ReadyPayload): void;
}
