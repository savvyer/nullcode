import { BranchPicker, WorktreeToggle } from '../ui/worktree.ts';
import type { Context } from '../kernel.ts';

export function worktrees(ctx: Context): void {
  ctx.register('ui.composer', 'branch', { place: 'below', order: 6, component: BranchPicker });
  ctx.register('ui.composer', 'worktree', { place: 'below', order: 7, component: WorktreeToggle });
}
