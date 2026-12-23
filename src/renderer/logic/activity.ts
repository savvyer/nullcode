import type { Activity } from '../../shared/activity.ts';
import { TASK_TOOLS } from '../../shared/tasks.ts';
import { L } from '../i18n.ts';
import { fmtK } from './format.ts';

const attempt = (a: Activity) => (a.attempt ? L(`, повтор ${a.attempt} из ${a.maxAttempts}`, `, retry ${a.attempt} of ${a.maxAttempts}`) : '');

/** What the agent does while it calls a tool. */
function toolDoing(name: string): string {
  if (name.startsWith('browser')) return L('Работаю в браузере', 'Using the browser');
  if ((TASK_TOOLS as readonly string[]).includes(name)) return L('Обновляю список задач', 'Updating the task list');
  switch (name) {
    case 'bash':
      return L('Выполняю команду', 'Running a command');
    case 'read':
      return L('Читаю файл', 'Reading a file');
    case 'write':
      return L('Пишу файл', 'Writing a file');
    case 'edit':
      return L('Правлю файл', 'Editing a file');
    case 'grep':
    case 'find':
    case 'ls':
      return L('Ищу в файлах', 'Searching the files');
    case 'web_search':
      return L('Ищу в вебе', 'Searching the web');
    case 'web_fetch':
      return L('Читаю веб-страницу', 'Reading a web page');
    case 'subagent':
      return L('Работаю с субагентом', 'Running a subagent');
    case 'background_stop':
      return L('Останавливаю фоновую задачу', 'Stopping a background task');
    case 'codemode':
      return L('Выполняю скрипт', 'Running a script');
    default:
      return name ? L(`Вызываю ${name}`, `Calling ${name}`) : L('Работаю', 'Working');
  }
}

/** @param a null: the agent works, and nothing more is known. */
export function activityText(a: Activity | null): string {
  switch (a?.kind) {
    case 'waiting':
      return L('Жду ответа модели', 'Waiting for the model') + (a.progress ? L(` · в чате ~${fmtK(a.progress.total)} токенов`, ` · ~${fmtK(a.progress.total)} tokens in the chat`) : '');
    case 'prefill': {
      const p = a.progress;
      if (p?.processed === undefined) return L('Модель читает чат', 'The model reads the chat') + (p ? L(`: ~${fmtK(p.total)} токенов`, `: ~${fmtK(p.total)} tokens`) : '');
      const read = L(`${fmtK(p.processed)} из ${fmtK(p.total)} токенов`, `${fmtK(p.processed)} of ${fmtK(p.total)} tokens`);
      return a.reread
        ? L(`Кэш сброшен, модель перечитывает весь чат: ${read}`, `The cache was lost, the model rereads the whole chat: ${read}`)
        : L(`Модель читает чат: ${read}`, `The model reads the chat: ${read}`);
    }
    case 'thinking':
      return L('Размышляю', 'Thinking');
    case 'writing':
      return L('Пишу ответ', 'Writing the reply');
    case 'calling':
      if (a.tool === 'codemode') return L('Пишу скрипт', 'Writing a script');
      return a.tool ? toolDoing(a.tool) : L('Пишу вызов инструмента', 'Writing a tool call');
    case 'running':
      return (a.count ?? 1) > 1 ? L(`Выполняю инструменты: ${a.count}`, `Running ${a.count} tools`) : toolDoing(a.tool ?? '');
    case 'compacting':
      return L('Сжимаю контекст', 'Compacting the context') + attempt(a);
    case 'retrying':
      return L('Ошибка провайдера', 'Provider error') + attempt(a);
    case undefined:
      return L('Работаю', 'Working');
  }
}
