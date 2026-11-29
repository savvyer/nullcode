/**
 * nullcode tasks: a pi extension with the tools `task_create`, `task_update` and `task_list`, a
 * task list the user sees above the composer. Protocol, file format and list operations:
 * src/shared/tasks.ts.
 *
 * - The session's own instance (the default export) names the list after its session; each
 *   subagent loads its own instance (pi-extensions/subagents.ts) on the same list. Every instance
 *   is a separate copy of this module, so they share only the file and `globalThis`. Reads and
 *   writes are synchronous: one pi process holds them all, and a synchronous read-modify-write
 *   cannot interleave with another one.
 * - After every change the session's instance reports the list on the `tasks` event channel.
 * - The session's instance reminds the model of open tasks after a compaction and after
 *   `REMIND_AFTER_TURNS` turns without a task tool, as a hidden message (Claude Code's
 *   `todo_reminder`, same cadence).
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { eventMessage } from '../src/shared/extension-rpc.ts';
import {
  addTasks,
  allDone,
  EMPTY_LIST,
  formatTasks,
  LIST_ID,
  MAX_SUBJECT,
  MAX_TASKS,
  parseTaskList,
  TASK_CREATE_TOOL,
  TASK_LIST_TOOL,
  TASK_STATUSES,
  TASK_TOOLS,
  TASK_UPDATE_TOOL,
  TASKS_CHANNEL,
  TASKS_DIR_ENV,
  updateTask,
  type Task,
  type TaskList,
  type TaskUpdate,
} from '../src/shared/tasks.ts';

/** Turns without a task tool after which open tasks are shown to the model again. */
export const REMIND_AFTER_TURNS = 10;
/** Custom message type of the reminder (hidden in the chat). */
export const REMINDER_MESSAGE = 'nc-tasks-reminder';

/** Set by the session's instance: reports a changed list of its session. */
const PUBLISH = Symbol.for('nullcode.tasks.publish');
type Stash = { [PUBLISH]?: (listId: string, tasks: Task[]) => void };

function fileOf(listId: string): string {
  const dir = process.env[TASKS_DIR_ENV];
  if (!dir) throw new Error(`${TASKS_DIR_ENV} is not set`);
  if (!LIST_ID.test(listId)) throw new Error('invalid task list id');
  return path.join(dir, `${listId}.json`);
}

/** The list, or an empty one when there is no file or it is unreadable. */
export function loadList(listId: string): TaskList {
  try {
    return parseTaskList(JSON.parse(readFileSync(fileOf(listId), 'utf8'))) ?? EMPTY_LIST;
  } catch {
    return EMPTY_LIST;
  }
}

function saveList(listId: string, list: TaskList): void {
  const file = fileOf(listId);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(list), { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  (globalThis as Stash)[PUBLISH]?.(listId, list.tasks);
}

function result(text: string, tasks: Task[]): AgentToolResult<{ tasks: Task[] }> {
  return { content: [{ type: 'text', text }], details: { tasks } };
}

const CREATE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['tasks'],
  properties: {
    tasks: { type: 'array', minItems: 1, maxItems: MAX_TASKS, items: { type: 'string', minLength: 1, maxLength: MAX_SUBJECT }, description: 'Task subjects in order, short and imperative.' },
  },
} as const;

const UPDATE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'integer', minimum: 1 },
    status: { type: 'string', enum: [...TASK_STATUSES, 'deleted'], description: 'deleted removes the task.' },
    subject: { type: 'string', maxLength: MAX_SUBJECT },
    owner: { type: 'string', maxLength: 100, description: 'Who works on it, such as a subagent id; empty clears it.' },
  },
} as const;

/** Options of one instance. */
interface Options {
  /** The list this instance works on. */
  listId(ctx: ExtensionContext): string;
  /** The session's own instance: reports changes and reminds the model. */
  top: boolean;
}

/**
 * Builds the extension.
 * @param options Which list, and whether this is the session's own instance.
 */
export function createTasksExtension(options: Options): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: TASK_CREATE_TOOL,
      label: 'Create tasks',
      description: `Add tasks to the task list the user sees, shared with your subagents. Use it for work of three or more steps, not for one simple task. Add the known steps at once; when every task is completed, this starts a new list. Mark each task in_progress when you start it and completed as soon as it is done, with ${TASK_UPDATE_TOOL}.`,
      promptSnippet: 'Plan multi-step work as a task list the user sees',
      parameters: CREATE_PARAMS as never,
      async execute(_id, raw, _signal, _onUpdate, ctx) {
        const listId = options.listId(ctx);
        const r = addTasks(loadList(listId), (raw as { tasks: string[] }).tasks);
        if (!r.ok) throw new Error(r.error);
        saveList(listId, r.list);
        return result(formatTasks(r.created), r.list.tasks);
      },
    });

    pi.registerTool({
      name: TASK_UPDATE_TOOL,
      label: 'Update task',
      description: 'Change one task: its status, subject or owner. Keep one task in_progress while you work; delete tasks that no longer match the work.',
      parameters: UPDATE_PARAMS as never,
      async execute(_id, raw, _signal, _onUpdate, ctx) {
        const update = raw as TaskUpdate;
        const listId = options.listId(ctx);
        const r = updateTask(loadList(listId), update);
        if (!r.ok) throw new Error(r.error);
        saveList(listId, r.list);
        const done = r.list.tasks.filter((t) => t.status === 'completed').length;
        return result(`Updated #${update.id}. ${done}/${r.list.tasks.length} completed.`, r.list.tasks);
      },
    });

    pi.registerTool({
      name: TASK_LIST_TOOL,
      label: 'List tasks',
      description: 'Show the task list: id, status and owner of each task.',
      parameters: { type: 'object', additionalProperties: false, properties: {} } as never,
      async execute(_id, _raw, _signal, _onUpdate, ctx) {
        const { tasks } = loadList(options.listId(ctx));
        return result(formatTasks(tasks), tasks);
      },
    });

    if (!options.top) return;

    /** Turns since the last one that used a task tool. */
    let turns = 0;
    let used = false;
    let compacted = false;
    const reminder = (ctx: ExtensionContext): string | null => {
      const { tasks } = loadList(options.listId(ctx));
      if (allDone(tasks)) return null;
      turns = 0;
      compacted = false;
      return `Your task list:\n${formatTasks(tasks)}\nKeep it current with ${TASK_UPDATE_TOOL}; if it no longer matches the work, update or delete the tasks.`;
    };

    pi.on('session_start', (_event, ctx) => {
      turns = 0;
      used = false;
      compacted = false;
      const own = options.listId(ctx);
      (globalThis as Stash)[PUBLISH] = (listId, tasks) => {
        if (listId === own) ctx.ui.notify(eventMessage(TASKS_CHANNEL, tasks), 'info');
      };
    });
    pi.on('session_shutdown', () => {
      delete (globalThis as Stash)[PUBLISH];
    });
    pi.on('tool_call', (event) => {
      if (TASK_TOOLS.includes(event.toolName)) used = true;
    });
    pi.on('session_compact', () => {
      compacted = true;
    });
    // A manual /compact is followed by a new run; a compaction inside a run by its next turn.
    pi.on('before_agent_start', (_event, ctx) => {
      const content = compacted ? reminder(ctx) : null;
      return content ? { message: { customType: REMINDER_MESSAGE, content, display: false } } : undefined;
    });
    pi.on('turn_end', (event, ctx) => {
      turns = used ? 0 : turns + 1;
      used = false;
      const content = compacted || turns >= REMIND_AFTER_TURNS ? reminder(ctx) : null;
      if (!content) return undefined;
      return { entries: [...event.entries, { type: 'custom_message', customType: REMINDER_MESSAGE, content, display: false }] };
    });
  };
}

/** Extension entry point: the session's own instance, on the list named after its session. */
export default createTasksExtension({ listId: (ctx) => ctx.sessionManager.getSessionId(), top: true });
