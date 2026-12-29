/**
 * Background processes of the agent: protocol between the processes pi extension
 * (pi-package/extensions/processes.ts), the main process and the renderer.
 *
 * - A process is a shell command the agent started with `bash` and `background: true`, or one a
 *   `bash` command left running in its process group (`cmd &`, `nohup`; not on Windows, where a
 *   finished shell's children cannot be found). They live in the pi process of the session, are
 *   shared by its subagents, and end with it.
 * - The output of a process started in the background goes to its log in the top-level session's
 *   data folder (`processLogFile`, src/main/session-paths.ts); a process left behind keeps writing
 *   wherever its command sent it.
 * - The extension reports the whole list after every change on the `processes` event channel of
 *   src/shared/extension-rpc.ts; the pi host turns it into a `processes` event.
 * - The main process keeps the last list it got and stops a process with `/nc-process-stop <nonce> <id>`.
 */
import { isCount, isRecord } from './guards.ts';

export const PROCESSES_CHANNEL = 'processes';
export const STOP_COMMAND = 'nc-process-stop';
/** Stops background commands and subagents alike (pi-package/extensions/background.ts). */
export const STOP_TOOL = 'background_stop';
/** What it replaced, in transcripts of earlier versions. */
export const LEGACY_STOP_TOOLS: readonly string[] = ['bash_stop', 'subagent_stop'];
export const isStopTool = (name: string): boolean => name === STOP_TOOL || LEGACY_STOP_TOOLS.includes(name);
/** Custom message type of the note that tells the agent a process ended. */
export const RESULT_MESSAGE = 'nc-process-result';
/** The hidden note about processes the session started that ended while the app was closed. */
export const GONE_MESSAGE = 'nc-processes-gone';

/** Said to the agent of a command that moved to the background at its timeout, before the id. A saved transcript is searched for it (`MOVED_COMMAND`). */
export const GOES_ON = 'goes on in the background as';
export const MOVED_COMMAND = new RegExp(`${GOES_ON} (bg-[a-z0-9]+)`, 'g');

export const PROCESS_ID = /^bg-[a-z0-9]{4,16}$/;
/** Running at once in one pi process. */
export const MAX_RUNNING = 20;
/** Ended processes kept in the list. */
export const MAX_ENDED = 30;
/** A log past this size stops its process (a runaway loop would fill the disk). */
export const MAX_LOG_BYTES = 1024 ** 3;

/**
 * `running`; `exited`: it ended by itself, with `exitCode`; `stopped`: someone ended it (`stoppedBy`);
 * `gone`: a process left behind that is no longer there, its exit code unknown.
 */
type ProcessStatus = 'running' | 'exited' | 'stopped' | 'gone';
/** `limit`: its log reached `MAX_LOG_BYTES`; `quit`: its pi process ended. */
export type StoppedBy = 'user' | 'agent' | 'timeout' | 'limit' | 'quit';

export interface ProcessSnapshot {
  id: string;
  command: string;
  /** `bash`: started with `background: true`; `left`: a `bash` command left it running. */
  kind: 'bash' | 'left';
  status: ProcessStatus;
  exitCode: number | null;
  stoppedBy: StoppedBy | null;
  /** Its process group (the shell's pid); null on Windows. */
  pid: number | null;
  /** The log of a `bash` process, as the pi process names it (the host's name once the pi host passed it on); null for `left`. */
  log: string | null;
  /** The subagent that started it; null for the session itself. */
  subagent: string | null;
  toolCallId: string;
  /** ms since epoch. */
  startedAt: number;
  endedAt: number | null;
}

const STATUSES: readonly string[] = ['running', 'exited', 'stopped', 'gone'];
const STOPPERS: readonly string[] = ['user', 'agent', 'timeout', 'limit', 'quit'];

/** Checked like a subagent snapshot: the renderer shows its fields. */
function isProcessSnapshot(v: unknown): v is ProcessSnapshot {
  if (!isRecord(v)) return false;
  return typeof v['id'] === 'string' && PROCESS_ID.test(v['id']) && typeof v['command'] === 'string'
    && (v['kind'] === 'bash' || v['kind'] === 'left') && STATUSES.includes(v['status'] as string)
    && (v['exitCode'] === null || typeof v['exitCode'] === 'number') && (v['stoppedBy'] === null || STOPPERS.includes(v['stoppedBy'] as string))
    && (v['pid'] === null || isCount(v['pid'])) && (v['log'] === null || typeof v['log'] === 'string')
    && (v['subagent'] === null || typeof v['subagent'] === 'string') && typeof v['toolCallId'] === 'string'
    && isCount(v['startedAt']) && (v['endedAt'] === null || isCount(v['endedAt']));
}

export const isProcessList = (v: unknown): v is ProcessSnapshot[] => Array.isArray(v) && v.every(isProcessSnapshot);

export type StopReply = { ok: true; snapshot: ProcessSnapshot } | { ok: false; code: 'not-found'; message: string };

/** A command as one short line, for lists and notes. */
export function firstLine(command: string): string {
  const line = command.trim().split('\n')[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** The part of a process's log the panel reads. */
export interface ProcessOutput {
  text: string;
  /** Byte offset `text` starts at: past the requested one when only the end was sent. */
  from: number;
  /** Byte offset to continue from. */
  next: number;
}
/** Most bytes one read returns; an older part is skipped. */
export const MAX_OUTPUT_READ = 256 * 1024;
