import type { Activity } from '../../shared/activity.ts';
import { L } from '../i18n.ts';
import { fmtK } from './format.ts';

const attempt = (a: Activity) => (a.attempt ? L(`, повтор ${a.attempt} из ${a.maxAttempts}`, `, retry ${a.attempt} of ${a.maxAttempts}`) : '');

/**
 * @param a null: the agent works, and nothing more is known.
 * @param toolLabel What a tool is called in the app.
 */
export function activityText(a: Activity | null, toolLabel: (name: string) => string): string {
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
      return a.tool ? L(`Пишу вызов: ${toolLabel(a.tool)}`, `Writing a call: ${toolLabel(a.tool)}`) : L('Пишу вызов инструмента', 'Writing a tool call');
    case 'running':
      return (a.count ?? 1) > 1 ? L(`Выполняю инструменты: ${a.count}`, `Running ${a.count} tools`) : L(`Выполняю: ${toolLabel(a.tool ?? '')}`, `Running: ${toolLabel(a.tool ?? '')}`);
    case 'compacting':
      return L('Сжимаю контекст', 'Compacting the context') + attempt(a);
    case 'retrying':
      return L('Ошибка провайдера', 'Provider error') + attempt(a);
    case undefined:
      return L('Работаю', 'Working');
  }
}
