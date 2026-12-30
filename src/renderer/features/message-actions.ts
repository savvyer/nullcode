import { signal, useComputed } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { call } from '../bridge.ts';
import { L, locale, T } from '../i18n.ts';
import { fmtAgo, fmtFullTime } from '../logic/format.ts';
import { withoutLocal, type Item } from '../logic/transcript.ts';
import { isLive, type ItemProps, type SessionView } from '../types.ts';
import { CopyButton, IC } from '../ui/kit/index.ts';
import { toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

const hasEntry = (_s: SessionView, it: Item) => (it.kind === 'user' || it.kind === 'text') && it.entryId !== null;

/** One clock for every message: each re-renders only when its own text changes. */
const now = signal(Date.now());

function Ago({ at }: { at: number }): VNode {
  const ago = useComputed(() => fmtAgo(at, now.value, locale.value));
  return html`<time class="msg-time" dateTime=${new Date(at).toISOString()} data-tip=${fmtFullTime(at, locale.value)}>${ago.value}</time>`;
}

function TimeAction({ it }: ItemProps): VNode | null {
  // Keyed: `useComputed` keeps the `at` of its first render.
  return (it.kind === 'user' || it.kind === 'text') && it.at !== null ? html`<${Ago} key=${it.at} at=${it.at} />` : null;
}

function CopyAction({ it }: ItemProps): VNode {
  const text = it.kind === 'user' || it.kind === 'text' ? it.text : '';
  return html`<${CopyButton} kind="quiet" text=${text} tip=${L('Копировать сообщение', 'Copy message')} />`;
}

export function messageActions(ctx: Context): void {
  const sessions = ctx.need('sessions');
  /** Sessions whose branch is being made: their process may have to start first. */
  const forking = new Set<SessionView>();
  async function fork(s: SessionView, it: Item) {
    if (forking.has(s) || !isLive(s) || (it.kind !== 'user' && it.kind !== 'text') || !it.entryId) return;
    forking.add(s);
    try {
      const r = await call('sessions.fork', { sessionId: s.id, entryId: it.entryId });
      if (!r.ok) {
        toast(r.error);
        return;
      }
      const v = sessions.adopt(r.value, { project: s.project.value, prev: withoutLocal(s.t.value), prefill: r.value.prefill });
      await sessions.refresh();
      sessions.select(v.id);
    } finally {
      forking.delete(s);
    }
  }
  ctx.register('ui.messageActions', 'fork', { order: 10, label: T('Ветка отсюда', 'Branch from here'), icon: IC.branch, kinds: ['user', 'text'], enabled: hasEntry, run: (s: SessionView, it: Item) => void fork(s, it) });

  setInterval(() => { now.value = Date.now(); }, 15_000);
  ctx.register('ui.messageActions', 'time', { order: 0, kinds: ['user', 'text'], component: TimeAction });
  ctx.register('ui.messageActions', 'copy', { order: 5, kinds: ['user', 'text'], component: CopyAction });
}
