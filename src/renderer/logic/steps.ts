/** The agent's steps between its messages (thinking, tool calls), gathered into one line of the chat. */
import { L, ruCount } from '../i18n.ts';
import { baseOf } from './format.ts';
import { browserCall, type Item, type ThinkingItem, type ToolItem } from './transcript.ts';

export type Step = ThinkingItem | ToolItem;
/**
 * `key` counts the groups: the ids of their items change when a settled turn is rebuilt from its
 * entries. `stopped`: the user stopped the agent at these steps.
 */
export type Segment = { kind: 'item'; key: string; item: Item } | { kind: 'steps'; key: string; items: Step[]; stopped: boolean };

/** @param hidden Tools the chat does not show. */
export function segments(items: readonly Item[], hidden: (tool: string) => boolean): Segment[] {
  const out: Segment[] = [];
  let groups = 0;
  for (const item of items) {
    if (item.kind === 'tool' && hidden(item.name)) continue;
    const last = out.at(-1);
    // Told about the request between two steps: above them, so it does not cut their line in two.
    if (item.kind === 'notice' && item.code === 'cache-lost' && last?.kind === 'steps') out.splice(-1, 0, { kind: 'item', key: item.id, item });
    else if (item.kind !== 'thinking' && item.kind !== 'tool') {
      if (item.kind === 'notice' && item.code === 'aborted' && last?.kind === 'steps') last.stopped = true;
      out.push({ kind: 'item', key: item.id, item });
    }
    else if (last?.kind === 'steps') last.items.push(item);
    else out.push({ kind: 'steps', key: `steps:${groups++}`, items: [item], stopped: false });
  }
  return out;
}

/** A script's calls come in its place; the script itself follows them only when it failed or it alone holds what they returned. */
export const flatSteps = (items: readonly Step[], hidden: (tool: string) => boolean): Step[] => items.flatMap((i): Step[] => {
  if (i.kind !== 'tool') return [i];
  const calls = i.nested.filter((n) => !hidden(n.name));
  if (calls.length === 0) return [i];
  if (i.status === 'error') return [...calls, i];
  // A subagent's row opens its transcript.
  const bare = calls.filter((n) => n.status === 'done' && !n.output && n.images.length === 0 && n.name !== 'subagent');
  if (i.status !== 'done' || bare.length === 0) return calls;
  return calls.length === 1 ? [{ ...calls[0]!, output: i.output }] : [...calls, i];
});

/** The script only carried the calls that stand before it: they are what was done, unless it failed itself. */
const isCarrier = (i: Step, steps: readonly Step[]): boolean => i.kind === 'tool' && i.nested.some((n) => steps.some((x) => x.kind === 'tool' && x.toolCallId === n.toolCallId));

/** Calls that failed; a script that failed because of its call counts once. */
export const failures = (steps: readonly Step[]): number =>
  steps.filter((i) => i.kind === 'tool' && i.status === 'error' && !(isCarrier(i, steps) && i.nested.some((n) => n.status === 'error'))).length;

type Kind = 'command' | 'edit' | 'read' | 'search' | 'web' | 'page' | 'subagent' | 'browser' | 'script' | 'other';

function kindOf(t: ToolItem): Kind {
  if (browserCall(t.name, t.args)) return 'browser';
  switch (t.name) {
    case 'bash': return 'command';
    case 'edit':
    case 'write': return 'edit';
    case 'read': return 'read';
    case 'grep':
    case 'find':
    case 'ls': return 'search';
    case 'web_search': return 'web';
    case 'web_fetch': return 'page';
    case 'subagent': return 'subagent';
    case 'codemode': return 'script';
    default: return 'other';
  }
}

function did(kind: Kind, calls: ToolItem[]): string {
  const n = calls.length;
  switch (kind) {
    case 'command':
      return n === 1 ? L('выполнил команду', 'ran a command') : L(`выполнил ${ruCount(n, 'команду', 'команды', 'команд')}`, `ran ${n} commands`);
    case 'edit':
    case 'read': {
      const paths = [...new Set(calls.map((t) => String(t.args['path'] ?? t.args['file_path'] ?? '')))];
      const what = paths.length === 1 && paths[0] ? baseOf(paths[0]) : L(ruCount(paths.length, 'файл', 'файла', 'файлов'), paths.length === 1 ? 'a file' : `${paths.length} files`);
      return kind === 'edit' ? L(`изменил ${what}`, `edited ${what}`) : L(`прочитал ${what}`, `read ${what}`);
    }
    case 'search':
      return L('искал в файлах', 'searched the files');
    case 'web':
      return L('искал в вебе', 'searched the web');
    case 'page':
      return n === 1 ? L('прочитал веб-страницу', 'read a web page') : L('прочитал веб-страницы', 'read web pages');
    case 'subagent':
      return n === 1 ? L('запустил субагента', 'started a subagent') : L(`запустил ${ruCount(n, 'субагента', 'субагентов', 'субагентов')}`, `started ${n} subagents`);
    case 'browser':
      return L('работал в браузере', 'used the browser');
    case 'script':
      return n === 1 ? L('выполнил скрипт', 'ran a script') : L(`выполнил ${ruCount(n, 'скрипт', 'скрипта', 'скриптов')}`, `ran ${n} scripts`);
    case 'other': {
      const names = [...new Set(calls.map((t) => t.name))];
      return names.length === 1 ? L(`вызвал ${names[0]}`, `used ${names[0]}`) : L(`вызвал ${ruCount(names.length, 'инструмент', 'инструмента', 'инструментов')}`, `used ${names.length} other tools`);
    }
  }
}

/** What finished steps did, in the order they began; empty when there was only thinking. */
export function stepsText(steps: readonly Step[]): string {
  const kinds = new Map<Kind, ToolItem[]>();
  for (const i of steps) {
    if (i.kind !== 'tool' || isCarrier(i, steps)) continue;
    const kind = kindOf(i);
    kinds.set(kind, [...(kinds.get(kind) ?? []), i]);
  }
  const text = [...kinds].map(([kind, calls]) => did(kind, calls)).join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
