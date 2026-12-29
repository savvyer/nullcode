import { signal } from '@preact/signals';
import { EMPTY_BROWSER_STATE, type BrowserState } from '../../shared/browser.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { L, T } from '../i18n.ts';
import { isLive } from '../types.ts';
import { agentLabel, BrowserPanel, BrowserSettings, closePage, openPage, selectPage, tabTitle } from '../ui/browser.ts';
import { attachmentId } from '../ui/composer.ts';
import { IC } from '../ui/kit/index.ts';
import { announceTab, isShown, showPanel } from '../ui/panels.ts';
import { toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function browser(ctx: Context): void {
  const states = viewState(() => signal<BrowserState>({ ...EMPTY_BROWSER_STATE }));
  const fetched = viewState(() => ({ done: false }));
  const sessions = ctx.need('sessions');
  ctx.provide('browser', { of: states });
  onEvent('browser.state', ({ sessionId, state, agentOpened }) => {
    const view = sessions.view(sessionId);
    states(view).value = state;
    if (agentOpened && sessions.activeId.value === sessionId) announceTab(view, 'browser');
  });
  // A picked element goes straight into the session's composer, as a chip with all its context.
  onEvent('browser.picked', ({ sessionId, element }) => {
    const view = sessions.view(sessionId);
    view.attachments.value = [...view.attachments.value, { id: attachmentId(), kind: 'element', token: element.token, name: element.label, url: element.url }];
  });
  // Only where the user looks: the agent hears of its own downloads itself.
  onEvent('browser.download', ({ sessionId, tabId, file }) => {
    const view = sessions.active.value;
    if (view.id === sessionId && states(view).value.activeTabId === tabId && isShown(view, 'browser')) toast(L(`Встроенный браузер не скачивает файлы: ${file}`, `The built-in browser does not download files: ${file}`));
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
          ...(agent ? { agent: { label: agentLabel(st), busy: st.agentBusy } } : {}),
        };
      });
    },
    ready: isLive,
    open: openPage,
    select: selectPage,
    close: closePage,
    component: BrowserPanel,
  });
  ctx.register('ui.keys', 'browser-pick', {
    combo: 'mod+shift+s',
    run: (e) => {
      const view = sessions.active.value;
      if (!isLive(view)) return false;
      e.preventDefault();
      if (!states(view).value.tabs.length) {
        // Nothing to pick from yet: a page to enter the address in.
        openPage(view);
        return true;
      }
      showPanel(view, 'browser');
      void call('browser.pick', { sessionId: view.id, on: !states(view).value.picking }).then((r) => { if (r.ok) states(view).value = r.value; else toast(r.error); });
      return true;
    },
  });
}
