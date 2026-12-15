import { effect, signal } from '@preact/signals';
import { EMPTY_BROWSER_STATE, type BrowserState } from '../../shared/browser.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { isLive } from '../types.ts';
import { agentLabel, BrowserPanel, BrowserSettings, closePage, openPage, selectPage, tabTitle } from '../ui/browser.ts';
import { attachmentId } from '../ui/composer.ts';
import { IC } from '../ui/icons.ts';
import { shownPanel } from '../ui/panels.ts';
import { openPanel, panel, panelOpen, toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function browser(ctx: Context): void {
  const states = viewState(() => signal<BrowserState>({ ...EMPTY_BROWSER_STATE }));
  const fetched = viewState(() => ({ done: false }));
  /** The agent opened a page while another tool's tab was shown. */
  const unseen = viewState(() => signal(false));
  const sessions = ctx.need('sessions');
  ctx.provide('browser', { of: states });
  onEvent('browser.state', ({ sessionId, state, agentOpened }) => {
    const view = sessions.view(sessionId);
    const shown = shownPanel(view);
    states(view).value = state;
    if (!agentOpened || sessions.activeId.value !== sessionId) return;
    if (!panelOpen.value || shown === null) openPanel('browser');
    else if (shown !== 'browser') {
      // The shown tab may be a fallback for a closed page; the new page must not take its place.
      panel.value = shown;
      unseen(view).value = true;
    }
  });
  // A picked element goes straight into the session's composer, as a chip with all its context.
  onEvent('browser.picked', ({ sessionId, element }) => {
    const view = sessions.view(sessionId);
    view.attachments.value = [...view.attachments.value, { id: attachmentId(), kind: 'element', token: element.token, name: element.label, url: element.url }];
  });
  // Tabs that exist from before this view (a reloaded window) come from the main process.
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view) || fetched(view).done) return;
    fetched(view).done = true;
    void call('browser.state', { sessionId: view.id }).then((r) => { if (r.ok) states(view).value = r.value; });
  });
  ctx.register('ui.settings', 'browser', { order: 19, label: T('Браузер', 'Browser'), component: BrowserSettings });
  ctx.register('ui.panels', 'browser', {
    label: T('Браузер', 'Browser'),
    icon: IC.globe,
    order: 20,
    tabs: (s) => {
      const st = states(s).value;
      return st.tabs.map((t) => {
        const agent = t.id === st.agentTabId;
        return {
          id: t.id,
          title: tabTitle(t),
          tip: `${tabTitle(t)}\n${t.url}`,
          current: t.id === st.activeTabId,
          loading: t.loading,
          ...(agent ? { agent: { label: agentLabel(st), busy: st.agentBusy }, dot: unseen(s).value } : {}),
        };
      });
    },
    ready: isLive,
    open: openPage,
    select: selectPage,
    close: closePage,
    component: BrowserPanel,
  });
  effect(() => {
    const view = sessions.active.value;
    if (panelOpen.value && shownPanel(view) === 'browser') unseen(view).value = false;
  });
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
