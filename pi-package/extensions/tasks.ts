/**
 * The tools `task_create`, `task_update` and `task_list`: a task list the user sees above the
 * composer. Protocol, file format and list operations: src/shared/tasks.ts.
 *
 * - The session's own instance (the default export) names the list after its session; each
 *   subagent loads its own instance (pi-package/extensions/subagents.ts) on the same list. Every instance
 *   is a separate copy of this module, so they share only the file and `globalThis`. Reads and
 *   writes are synchronous: one pi process holds them all, and a synchronous read-modify-write
 *   cannot interleave with another one.
 * - After every change the session's instance reports the list on the `tasks` event channel.
 * - The session's instance reminds the model of open tasks after a compaction and after
 *   `REMIND_AFTER_TURNS` turns without a task tool, as a hidden message (Claude Code's
 *   `todo_reminder`, same cadence).
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import { writeFileAtomicSync } from '../../src/main/fs-util.ts';
import { eventMessage } from '../../src/shared/extension-rpc.ts';
import { sessionsDirFromEnv } from './env.ts';
import { taskListFile } from '../../src/main/session-paths.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { NAMESPACES } from '../../src/shared/tool-namespaces.ts';
import {
  addTasks,
  allDone,
  doneCount,
  EMPTY_LIST,
  formatTasks,
  MAX_OWNER,
  MAX_SUBJECT,
  MAX_TASKS,
  parseTaskList,
  TASK_CREATE_TOOL,
  TASK_LIST_TOOL,
  TASK_STATUSES,
  TASK_TOOLS,
  TASK_UPDATE_TOOL,
  TASKS_CHANNEL,
  updateTask,
  type Task,
  type TaskList,
  type TaskUpdate,
} from '../../src/shared/tasks.ts';

/** Turns without a task tool after which open tasks are shown to the model again. */
export const REMIND_AFTER_TURNS = 10;
const REMINDER_MESSAGE = 'nc-tasks-reminder';

/** Set by the session's instance: reports a changed list of its session. */
const PUBLISH = Symbol.for('nullcode.tasks.publish');
type Stash = { [PUBLISH]?: (listId: string, tasks: Task[]) => void };

function fileOf(listId: string): string {
  return taskListFile(sessionsDirFromEnv(), listId);
}

function loadList(listId: string): TaskList {
  try {
    return parseTaskList(JSON.parse(readFileSync(fileOf(listId), 'utf8'))) ?? EMPTY_LIST;
  } catch {
    return EMPTY_LIST;
  }
}

function saveList(listId: string, list: TaskList): void {
  writeFileAtomicSync(fileOf(listId), JSON.stringify(list));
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

/**
 * Models sometimes create one task per call, as `{ title }` (seen with qwen4, December 2026). With
 * other fields it is left alone: pi's error then shows the arguments as the model wrote them.
 */
export function createArguments(raw: unknown): unknown {
  return isRecord(raw) && typeof raw['title'] === 'string' && Object.keys(raw).length === 1 ? { tasks: [raw['title']] } : raw;
}

const UPDATE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'integer', minimum: 1 },
    status: { type: 'string', enum: [...TASK_STATUSES, 'deleted'] },
    subject: { type: 'string', maxLength: MAX_SUBJECT },
    owner: { type: 'string', maxLength: MAX_OWNER, description: 'Id of the subagent working on it; give that subagent the task id so it marks it completed. Empty clears.' },
  },
} as const;

/*
 * Model-facing text, kept short: the declarations go with every request. The session's own
 * instance owns the list; a subagent adds to it only when its brief asks.
 */
const CREATE_TEXT = 'Add tasks to the task list the user sees, shared with your subagents. Use it for work of three or more steps, not for one simple task. Add all known steps in one call. If every task is completed, the list starts over.';
const CHILD_CREATE_TEXT = 'Add tasks to the task list of the agent that started you, which the user sees. Only when asked to.';
const UPDATE_TEXT = 'Change one task. Set in_progress when you start it and completed as soon as it is done, both updates in one message. Keep one task of your own in_progress, delete tasks that no longer apply, and leave none in_progress when the work ends.';

interface Options {
  listId(ctx: ExtensionContext): string;
  /** The session's own instance: reports changes and reminds the model. */
  top: boolean;
}

export function createTasksExtension(options: Options): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: TASK_CREATE_TOOL,
      label: 'Create tasks',
      description: options.top ? CREATE_TEXT : CHILD_CREATE_TEXT,
      ...(options.top ? { promptSnippet: 'Track multi-step work in a task list the user sees' } : {}),
      exposure: 'deferred',
      namespace: NAMESPACES.tasks,
      parameters: CREATE_PARAMS as never,
      prepareArguments: createArguments as never,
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
      description: UPDATE_TEXT,
      exposure: 'deferred',
      namespace: NAMESPACES.tasks,
      parameters: UPDATE_PARAMS as never,
      async execute(_id, raw, _signal, _onUpdate, ctx) {
        const update = raw as TaskUpdate;
        const listId = options.listId(ctx);
        const r = updateTask(loadList(listId), update);
        if (!r.ok) throw new Error(r.error);
        saveList(listId, r.list);
        const { tasks } = r.list;
        return result(`${update.status === 'deleted' ? 'Deleted' : 'Updated'} #${update.id}. ${doneCount(tasks)}/${tasks.length} completed.`, tasks);
      },
    });

    pi.registerTool({
      name: TASK_LIST_TOOL,
      label: 'List tasks',
      description: 'Show the task list. Needed only when subagents may have changed it.',
      exposure: 'deferred',
      namespace: NAMESPACES.tasks,
      parameters: { type: 'object', additionalProperties: false, properties: {} } as never,
      async execute(_id, _raw, _signal, _onUpdate, ctx) {
        const { tasks } = loadList(options.listId(ctx));
        return result(formatTasks(tasks), tasks);
      },
    });

    if (!options.top) return;

    /** Turns since the last one that used a task tool. */
    let turns = 0;
    /** This turn called a task tool; `tool_call` also sees calls from codemode scripts, which `turn_end`'s `toolResults` do not. */
    let used = false;
    let compacted = false;
    /** The reminder text, or null when nothing is open; either way the next one is due in `REMIND_AFTER_TURNS`. */
    const reminder = (ctx: ExtensionContext): string | null => {
      turns = 0;
      compacted = false;
      const { tasks } = loadList(options.listId(ctx));
      if (allDone(tasks)) return null;
      return `Automatic reminder, not from the user; do not mention it. Task list:\n${formatTasks(tasks)}\nUpdate it with tools.${TASK_UPDATE_TOOL}() in a codemode script if it is out of date.`;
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

/** The session's own instance, on the list named after its session. */
export default createTasksExtension({ listId: (ctx) => ctx.sessionManager.getSessionId(), top: true });
