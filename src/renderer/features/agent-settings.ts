import { T } from '../i18n.ts';
import { AgentSettingsSection, SystemCards } from '../ui/settings.ts';
import type { Context } from '../kernel.ts';

export function agentSettings(ctx: Context): void {
  ctx.register('ui.settings', 'agent', { order: 18, label: T('Агент', 'Agent'), component: AgentSettingsSection });
  ctx.register('ui.empty', 'system', { order: 20, component: SystemCards });
}
