import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { call } from '../bridge.ts';
import { L, T } from '../i18n.ts';
import type { Item } from '../logic/transcript.ts';
import { isLive, type ItemProps, type SessionView } from '../types.ts';
import { IC } from '../ui/icons.ts';
import { toast } from '../ui/state.ts';
import { CopyButton } from '../ui/widgets.ts';
import type { Context } from '../kernel.ts';

const hasEntry = (_s: SessionView, it: Item) => (it.kind === 'user' || it.kind === 'text') && it.entryId !== null;

function CopyAction({ it }: ItemProps): VNode {
  const text = it.kind === 'user' || it.kind === 'text' ? it.text : '';
  return html`<${CopyButton} text=${text} title=${L('Копировать сообщение', 'Copy message')} />`;
}

export function messageActions(ctx: Context): void {
  const sessions = ctx.need('sessions');
  async function fork(s: SessionView, it: Item) {
    if (!isLive(s) || (it.kind !== 'user' && it.kind !== 'text') || !it.entryId) return;
    const r = await call('sessions.fork', { sessionId: s.id, entryId: it.entryId });
    if (!r.ok) {
      toast(r.error);
      return;
    }
    const v = sessions.adopt(r.value, { project: s.project.value, prev: s.t.value, prefill: r.value.prefill });
    await sessions.refresh();
    sessions.select(v.id);
  }
  ctx.register('ui.messageActions', 'fork', { order: 10, label: T('Ветка отсюда', 'Branch from here'), icon: IC.branch, kinds: ['user', 'text'], enabled: hasEntry, run: (s: SessionView, it: Item) => void fork(s, it) });

  ctx.register('ui.messageActions', 'copy', { order: 5, kinds: ['user', 'text'], component: CopyAction });
}
