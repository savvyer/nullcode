import { signal } from '@preact/signals';
import { T } from '../i18n.ts';
import { store } from '../store.ts';
import type { BackgroundService, SessionView } from '../types.ts';
import { BackgroundActions, BackgroundChip, BackgroundPanel, BACKGROUND_PANEL, openProcess } from '../ui/background.ts';
import { IC } from '../ui/kit/index.ts';
import { showPanel } from '../ui/panels.ts';
import { persist } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function background(ctx: Context): void {
  /** The tab is open, in every session. */
  const tab = signal<boolean>(store.get('nc.processesTab', false));
  persist(tab, 'nc.processesTab');
  const show = (view: SessionView, processId?: string) => {
    if (processId) openProcess(view).value = processId;
    tab.value = true;
    showPanel(view, BACKGROUND_PANEL);
  };
  const service: BackgroundService = { show };
  ctx.provide('background', service);
  const label = T('Фоновые задачи', 'Background tasks');
  ctx.register('ui.panels', BACKGROUND_PANEL, {
    label,
    icon: IC.pulse,
    order: 12,
    tabs: () => (tab.value ? [{ id: BACKGROUND_PANEL, title: label }] : []),
    open: (s) => show(s),
    close: () => { tab.value = false; },
    component: BackgroundPanel,
    actions: BackgroundActions,
  });
  ctx.register('ui.composer', 'background', { place: 'above', order: 40, component: BackgroundChip });
}
