/** Plugin groups shown in Settings → Plugins. */
import { T } from '../i18n.ts';

export const G = {
  core: T('Ядро', 'Core'),
  agent: T('Агент', 'Agent'),
  ui: T('Интерфейс', 'Interface'),
} as const;
