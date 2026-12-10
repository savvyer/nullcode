import { effect, signal } from '@preact/signals';
import { EMPTY_BROWSER_STATE, type BrowserState } from '../../shared/browser.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { isLive } from '../types.ts';
import { BrowserPanel, BrowserSettings } from '../ui/browser.ts';
import { attachmentId } from '../ui/composer.ts';
import { IC } from '../ui/icons.ts';
import { openPanel, panel, panelOpen, toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function browser(ctx: Context): void {
  const states = viewState(() => signal<BrowserState>({ ...EMPTY_BROWSER_STATE }));
  const fetched = viewState(() => ({ done: false }));
  /** The agent opened a page while another panel was shown. */
  const dot = signal(false);
  const sessions = ctx.need('sessions');
  ctx.provide('browser', { of: states });
  onEvent('browser.state', ({ sessionId, state, agentOpened }) => {
    states(sessions.view(sessionId)).value = state;
    if (!agentOpened || sessions.activeId.value !== sessionId) return;
    if (!panelOpen.value) openPanel('browser');
    else if (panel.value !== 'browser') dot.value = true;
  });
  // A picked element goes straight into the session's composer, as a chip with all its context.
  onEvent('browser.picked', ({ sessionId, element }) => {
    const view = sessions.view(sessionId);
    view.attachments.value = [...view.attachments.value, { id: attachmentId(), kind: 'element', token: element.token, name: element.label, url: element.url }];
  });
  effect(() => { if (panelOpen.value && panel.value === 'browser') dot.value = false; });
  // Tabs that exist from before this view (a reloaded window) come from the main process.
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view) || fetched(view).done) return;
    fetched(view).done = true;
    void call('browser.state', { sessionId: view.id }).then((r) => { if (r.ok) states(view).value = r.value; });
  });
  ctx.register('ui.settings', 'browser', { order: 19, label: T('Браузер', 'Browser'), component: BrowserSettings });
  ctx.register('ui.panels', 'browser', { label: T('Браузер', 'Browser'), icon: IC.globe, order: 20, component: BrowserPanel, dot: () => dot.value });
  ctx.register('ui.keys', 'browser-pick', {
    combo: 'mod+s',
    run: (e) => {
      const view = sessions.active.value;
      if (!e.shiftKey || !isLive(view)) return false;
      e.preventDefault();
      openPanel('browser');
      void call('browser.pick', { sessionId: view.id, on: !states(view).value.picking }).then((r) => { if (r.ok) states(view).value = r.value; else toast(r.error); });
      return true;
    },
  });
}
