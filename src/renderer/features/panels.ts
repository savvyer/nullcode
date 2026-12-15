import { effect } from '@preact/signals';
import type { Context } from '../kernel.ts';
import { noteTabs } from '../ui/panels.ts';

/** Follows the tabs of the right sidebar. Loaded last: an effect subscribes only to the panels registered before it. */
export function panels(ctx: Context): void {
  const sessions = ctx.need('sessions');
  effect(() => noteTabs(sessions.active.value));
}
