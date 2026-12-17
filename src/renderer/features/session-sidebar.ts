import { T } from '../i18n.ts';
import { IC } from '../ui/kit/index.ts';
import { SearchModal } from '../ui/modals.ts';
import { MOD, searchOpen } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function sessionSidebar(ctx: Context): void {
  ctx.register('ui.sidebar', 'search', { place: 'top', order: 20, label: T('Поиск', 'Search'), icon: IC.search, hint: `${MOD}K`, run: () => { searchOpen.value = true; } });
  ctx.register('ui.overlays', 'search', { order: 20, component: SearchModal });
  ctx.register('ui.keys', 'search', {
    combo: 'mod+k',
    run: (e) => {
      e.preventDefault();
      searchOpen.value = !searchOpen.value;
      return true;
    },
  });
}
