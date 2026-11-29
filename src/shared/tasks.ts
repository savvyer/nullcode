/**
 * The agent's task list: protocol between the tasks pi extension (pi-extensions/tasks.ts), the
 * main process and the renderer, and the list operations, which are pure.
 *
 * - One list per top-level session, shared by the session and its subagents (they run in the
 *   same pi process): `<NULLCODE_TASKS_DIR>/<session id>.json`. A fork or clone starts without
 *   one; the agent creates a new list if it needs one.
 * - The extension reports the list after every change on the `tasks` event channel of
 *   src/shared/extension-rpc.ts; the pi host turns it into a `tasks` event. A session without a
 *   running process is read from its file.
 */
import { isRecord } from './guards.ts';

/** Environment variable naming the list folder (`<userData>/agent/tasks`). */
export const TASKS_DIR_ENV = 'NULLCODE_TASKS_DIR';
/** Event channel of list updates. */
export const TASKS_CHANNEL = 'tasks';

export const TASK_CREATE_TOOL = 'task_create';
export const TASK_UPDATE_TOOL = 'task_update';
export const TASK_LIST_TOOL = 'task_list';
export const TASK_TOOLS: readonly string[] = [TASK_CREATE_TOOL, TASK_UPDATE_TOOL, TASK_LIST_TOOL];

export const MAX_TASKS = 100;
export const MAX_SUBJECT = 300;
export const MAX_OWNER = 100;
/** A list file name without `.json`: a session id (never `.`, `..` or a path). */
export const LIST_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

/**
 * Where a session's list lives. Joined with `/`, which Node accepts on every platform, so the
 * module needs no `node:path` (the renderer imports it too).
 * @param dir `NULLCODE_TASKS_DIR`.
 * @param listId Top-level session id; throws for anything else.
 */
export function taskListFile(dir: string, listId: string): string {
  if (!LIST_ID.test(listId)) throw new Error('invalid task list id');
  return `${dir}/${listId}.json`;
}

export type TaskStatus = 'pending' | 'in_progress' | 'completed';
export const TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in_progress', 'completed'];

export interface Task {
  /** 1, 2, ... within the list; never reused while the list lives. */
  id: number;
  subject: string;
  status: TaskStatus;
  /** Who works on it: a subagent id, or what the agent wrote. */
  owner?: string;
}

/** Content of a list file. */
export interface TaskList {
  v: 1;
  /** Id of the next task. */
  next: number;
  tasks: Task[];
}

/** Arguments of `task_update`. */
export interface TaskUpdate {
  id: number;
  status?: TaskStatus | 'deleted';
  subject?: string;
  owner?: string;
}

export const EMPTY_LIST: TaskList = { v: 1, next: 1, tasks: [] };

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** Checks one task (lists come from files). */
export function isTask(v: unknown): v is Task {
  return isRecord(v) && positive(v['id']) && typeof v['subject'] === 'string' && TASK_STATUSES.includes(v['status'] as TaskStatus)
    && (v['owner'] === undefined || typeof v['owner'] === 'string');
}

/**
 * Reads a list file's content.
 * @param v Parsed JSON.
 * @returns The list, or null when it is not one.
 */
export function parseTaskList(v: unknown): TaskList | null {
  if (!isRecord(v) || v['v'] !== 1 || !positive(v['next']) || !Array.isArray(v['tasks']) || !v['tasks'].every(isTask)) return null;
  return { v: 1, next: v['next'], tasks: v['tasks'] };
}

/** Number of completed tasks. */
export function doneCount(tasks: readonly Task[]): number {
  return tasks.filter((t) => t.status === 'completed').length;
}

/** No task is left to do (also true for an empty list). */
export function allDone(tasks: readonly Task[]): boolean {
  return doneCount(tasks) === tasks.length;
}

const cleanSubject = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, MAX_SUBJECT);

/**
 * Adds tasks. A list whose tasks are all completed is replaced: a new piece of work starts a new
 * list. Ids go on counting, so an old id in the transcript never names a new task.
 * @param list Current list.
 * @param subjects Task subjects, in order.
 * @returns The new list, or an error the model reads.
 */
export function addTasks(list: TaskList, subjects: readonly string[]): { ok: true; list: TaskList; created: Task[] } | { ok: false; error: string } {
  const clean = subjects.map(cleanSubject).filter(Boolean);
  if (clean.length === 0) return { ok: false, error: 'no task subjects given' };
  const base = allDone(list.tasks) ? { ...list, tasks: [] } : list;
  if (base.tasks.length + clean.length > MAX_TASKS) return { ok: false, error: `a list holds at most ${MAX_TASKS} tasks; delete finished ones first` };
  const created = clean.map((subject, i): Task => ({ id: base.next + i, subject, status: 'pending' }));
  return { ok: true, list: { v: 1, next: base.next + created.length, tasks: [...base.tasks, ...created] }, created };
}

/**
 * Changes or deletes one task.
 * @param list Current list.
 * @param update Validated arguments.
 * @returns The new list, or an error the model reads.
 */
export function updateTask(list: TaskList, update: TaskUpdate): { ok: true; list: TaskList } | { ok: false; error: string } {
  const task = list.tasks.find((t) => t.id === update.id);
  if (!task) {
    // In a fork the model sees ids of a list this session does not have.
    return { ok: false, error: list.tasks.length ? `no task #${update.id}. Current list:\n${formatTasks(list.tasks)}` : `no task #${update.id}: this session's list is empty and earlier ids are gone; add only the remaining tasks with ${TASK_CREATE_TOOL}` };
  }
  if (update.status === 'deleted') return { ok: true, list: { ...list, tasks: list.tasks.filter((t) => t !== task) } };
  const subject = update.subject === undefined ? '' : cleanSubject(update.subject);
  if (!update.status && !subject && update.owner === undefined) return { ok: false, error: 'nothing to change: give status, subject or owner' };
  const next: Task = { ...task };
  if (update.status) next.status = update.status;
  if (subject) next.subject = subject;
  if (update.owner !== undefined) {
    const owner = update.owner.trim().slice(0, MAX_OWNER);
    if (owner) next.owner = owner;
    else delete next.owner;
  }
  return { ok: true, list: { ...list, tasks: list.tasks.map((t) => (t === task ? next : t)) } };
}

/**
 * The list as the model reads it: one line per task.
 * @param tasks Tasks in order.
 * @returns `#1 [completed] Subject (owner)` lines, or a note for an empty list.
 */
export function formatTasks(tasks: readonly Task[]): string {
  if (tasks.length === 0) return 'The task list is empty.';
  return tasks.map((t) => `#${t.id} [${t.status}] ${t.subject}${t.owner ? ` (${t.owner})` : ''}`).join('\n');
}
