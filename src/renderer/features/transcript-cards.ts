import { call } from '../bridge.ts';
import { T } from '../i18n.ts';
import { isLive } from '../types.ts';
import { CompactionItemView, ExtUiItemView, ToolItemView } from '../ui/items.ts';
import type { Context } from '../kernel.ts';

export function transcriptCards(ctx: Context): void {
  const sessions = ctx.need('sessions');
  ctx.register('ui.items', 'tool', ToolItemView);

  ctx.register('ui.items', 'compaction', CompactionItemView);
  ctx.register('commands', '/compact', {
    needsSession: true,
    desc: T('Сжать контекст в сводку: /compact [что сохранить]', 'Compact the context into a summary: /compact [what to keep]'),
    async run(s, args) {
      if (!isLive(s)) return;
      // The context meter updates from the `session.stats` that follows the compaction.
      const r = await call('turn.compact', { sessionId: s.id, ...(args ? { instructions: args } : {}) });
      if (!r.ok && r.error.code !== 'pi-error') sessions.fail(s, r.error);
    },
  });

  ctx.register('ui.items', 'ext-ui', ExtUiItemView);
}
