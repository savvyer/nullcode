import { type SessionView } from '../types.ts';
import { trustAsk, TrustModal } from '../ui/modals.ts';
import type { Context } from '../kernel.ts';

export function projectTrust(ctx: Context): void {
  const sessions = ctx.need('sessions');
  const asked = new Set<string>();
  const check = ({ view }: { view: SessionView }) => {
    const path = view.project.value;
    if (!path || asked.has(path)) return;
    const p = sessions.project(path);
    if (!p || p.trust !== 'unset') return;
    asked.add(path);
    trustAsk.value = p;
  };
  ctx.on('session/activated', check);
  ctx.on('session/started', check);
  ctx.register('ui.overlays', 'trust', { order: 30, component: TrustModal });
}
