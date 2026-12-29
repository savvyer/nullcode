/**
 * `background_stop`: one tool for everything the agent runs in the background, background commands
 * (processes.ts) and subagents (subagents.ts). Each of those registers how it stops and lists its
 * own work here; neither reaches into the other.
 *
 * Both also record here, in the session that started it, what was started and stopped: a call from
 * a codemode script leaves no tool result of its own, and a resumed session, a clone or a fork reads
 * this record to know its background work.
 *
 * Process-wide on `globalThis`: each extension is bundled with its own copy of this module, and pi
 * re-imports extensions for every runtime it builds.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isRecord } from '../../src/shared/guards.ts';
import { STOP_TOOL } from '../../src/shared/processes.ts';

export interface BackgroundKind {
  /** Ids of this kind start with it. */
  prefix: string;
  /** Stops it and returns the text the agent reads; null when no such work is running. */
  stop(id: string): Promise<{ text: string } | null>;
  /** What runs now, one short entry each. */
  running(): string[];
}

const KEY = Symbol.for('nullcode.background');
const RECORD_ENTRY = 'nc-background';

/** Started: a command with `command` and its `pid`, a subagent with its session `file` and whether its call returned at once; or `stopped` by the agent. */
export interface BackgroundRecord {
  id: string;
  command?: string;
  /** The shell's, on POSIX also its process group; absent in sessions of earlier versions. */
  pid?: number;
  file?: string | null;
  /** Absent in sessions of earlier versions. */
  background?: boolean;
  stopped?: true;
}

export function recordBackground(pi: ExtensionAPI, record: BackgroundRecord): void {
  pi.appendEntry(RECORD_ENTRY, record);
}

/** The record an entry of the session holds, if it is one. */
export function backgroundRecord(entry: { type: string; customType?: string; data?: unknown }): BackgroundRecord | null {
  if (entry.type !== 'custom' || entry.customType !== RECORD_ENTRY || !isRecord(entry.data) || typeof entry.data['id'] !== 'string') return null;
  return entry.data as unknown as BackgroundRecord;
}

function kinds(): Map<string, BackgroundKind> {
  const stash = globalThis as { [KEY]?: Map<string, BackgroundKind> };
  return (stash[KEY] ??= new Map());
}

/** The latest registration of a prefix wins: it belongs to the runtime pi built last. */
export function setBackgroundKind(kind: BackgroundKind): void {
  kinds().set(kind.prefix, kind);
}

export function registerStopTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: STOP_TOOL,
    label: 'Stop background work',
    // Declared like bash: a model that started work with one call should not need a codemode script to stop it.
    description: 'Stop a background command (bg-…) or subagent (sa-…) you started, by its id.',
    parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } as never,
    async execute(_toolCallId, raw) {
      const { id } = raw as { id: string };
      const all = [...kinds().values()];
      const result = await all.find((k) => id.startsWith(k.prefix))?.stop(id);
      if (!result) {
        const others = all.flatMap((k) => k.running());
        throw new Error(`No background command or subagent ${id} is running. ${others.length ? `Running: ${others.join(', ')}.` : 'None is running.'}`);
      }
      recordBackground(pi, { id, stopped: true });
      return { content: [{ type: 'text', text: result.text }], details: { id } };
    },
  });
}
