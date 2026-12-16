import { SandboxToggle } from '../ui/sandbox.ts';
import type { Context } from '../kernel.ts';

export function sandbox(ctx: Context): void {
  ctx.register('ui.composer', 'sandbox', { place: 'below', order: 8, component: SandboxToggle });
}
