import { T } from '../i18n.ts';
import { OpenKeysAction } from '../ui/items.ts';
import { KeysSettings } from '../ui/providers.ts';
import { FirstRunCard } from '../ui/settings.ts';
import type { Context } from '../kernel.ts';

export function providers(ctx: Context): void {
  ctx.register('ui.settings', 'keys', { order: 15, label: T('Провайдеры', 'Providers'), component: KeysSettings });
  ctx.register('ui.empty', 'first-run', { order: 10, component: FirstRunCard });
  ctx.register('ui.errorActions', 'open-keys', { component: OpenKeysAction });
}
