import { modelRef, parseModelRef, type CallResult, type PromptAttachment } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import type { Context } from '../kernel.ts';
import { withPlainMentions } from '../logic/completer.ts';
import { answerUi, type UserItem } from '../logic/transcript.ts';
import { isLive, type AgentService, type ComposerAttachment, type LiveView, type SessionView } from '../types.ts';
import { CtxMeter, LostModel, ModelPicker } from '../ui/composer.ts';
import { putBack, returnQueued } from '../queued.ts';
import { toast } from '../ui/state.ts';
import { announceFirstBuild, wantsSandbox } from '../ui/sandbox.ts';
import { canMove, worktreePref } from '../ui/worktree.ts';

const asSent = (text: string, attachments: ComposerAttachment[]): UserItem => ({
  kind: 'user', id: 'outgoing', entryId: null, at: null, text,
  chips: attachments.map((a) => ({ kind: a.kind === 'upload' ? (a.fileKind === 'image' ? 'image' : 'file') : a.kind, name: a.name, path: '' })),
});

export function agentLoop(ctx: Context): void {
  const app = ctx.need('app');
  const sessions = ctx.need('sessions');
  const whileSending = async <R>(v: SessionView, message: UserItem, run: () => Promise<R>): Promise<R> => {
    v.sending.value = true;
    v.outgoing.value = message;
    try {
      return await run();
    } finally {
      v.sending.value = false;
      v.outgoing.value = null;
    }
  };
  // Together with the message as pi has it, so that it neither blinks nor stands twice.
  ctx.on('items/added', ({ view, before }) => {
    const { items, queued } = view.t.value;
    if (view.outgoing.value && (queued.some((q) => q.text === view.outgoing.value?.text) || items.slice(before.length).some((i) => i.kind === 'user'))) view.outgoing.value = null;
  });
  /** To the view's session, or to a new one for the draft. */
  async function deliver(view: SessionView, text: string, attachments: ComposerAttachment[], mentions: string[]): Promise<boolean> {
    const written = { text, attachments, mentions };
    // Without a key the prompt would only fail in pi: show the key card without starting a session.
    const model = agent.effectiveModel(view);
    const { provider } = parseModelRef(model);
    const lost = agent.lostModel(view) === model;
    if (lost || !app.keyFor(provider)) {
      sessions.fail(view, lost ? { code: 'model-not-found', message: model } : { code: 'no-api-key', message: `No API key for ${provider}`, detail: { provider } });
      putBack(view, [written]);
      return false;
    }
    const sent = withPlainMentions(text, mentions);
    const message = asSent(sent, attachments);
    const v = isLive(view) ? view : await whileSending(view, message, () => sessions.startIn(view.project.value));
    if (!v) {
      putBack(view, [written]);
      return false;
    }
    return whileSending(v, message, async () => {
      v.sent.value = [...v.sent.value, written];
      const disposition = await prompt(v, sent, attachments, mentions);
      if (disposition !== 'queued') v.sent.value = v.sent.value.filter((m) => m !== written);
      if (!disposition) putBack(v, [written]);
      return disposition !== null;
    });
  }
  async function prompt(v: LiveView, text: string, attachments: ComposerAttachment[], mentions: string[]): Promise<CallResult<'turn.prompt'>['disposition'] | null> {
    const list: PromptAttachment[] = [
      ...attachments.map((a): PromptAttachment => (a.kind === 'upload' ? { kind: 'upload', token: a.token } : a.kind === 'element' ? { kind: 'element', token: a.token } : { kind: 'chat', sessionId: a.sessionId })),
      ...mentions.map((path): PromptAttachment => ({ kind: 'file', path })),
    ];
    const sandbox = canMove(v) && wantsSandbox();
    if (sandbox) void announceFirstBuild();
    // Only the requests: the main process decides whether the session can move.
    const r = await call('turn.prompt', { sessionId: v.id, text, ...(list.length ? { attachments: list } : {}), ...(worktreePref.value ? { worktree: true } : {}), ...(sandbox ? { sandbox: true } : {}) });
    if (!r.ok) {
      sessions.fail(v, r.error);
      return null;
    }
    if (r.value.disposition === 'handled') void sessions.refreshStats(v);
    ctx.emit('prompt/sent', { view: v });
    return r.value.disposition;
  }
  const agent: AgentService = {
    effectiveModel: (v) => {
      const m = v.state.value?.model;
      return m ? modelRef(m.provider, m.id) : v.choice.value.model ?? app.settings.value?.defaultModel ?? '';
    },
    lostModel(v) {
      const saved = sessions.summary(v.id)?.model;
      const own = v.choice.value.model ?? (saved && modelRef(saved.provider, saved.id));
      const isLost = (ref: string) => {
        if (app.model(ref) && app.keyFor(parseModelRef(ref).provider)) return false;
        // A session that still runs on it lost nothing yet. While its provider is there, a stopped one may
        // start on it again: the main process also knows models the list lacks.
        const runs = v.status.value !== 'stopped' || app.keyFor(parseModelRef(ref).provider);
        return !(isLive(v) && (!v.state.value || (agent.effectiveModel(v) === ref && runs)));
      };
      if (!own || !isLost(own)) return null;
      // The one that stood in for it may be gone too: the user knows that one as the last.
      return v.t.value.answeredBy.findLast(isLost) ?? own;
    },
    send: deliver,
    async setQueueMode(v, item, mode) {
      const r = await call('turn.setQueueMode', { sessionId: v.id, text: item.raw, mode });
      if (!r.ok) toast(r.error);
    },
    async dequeue(v, item) {
      const r = await call('turn.dequeue', { sessionId: v.id, text: item.raw, mode: item.mode });
      if (!r.ok) {
        toast(r.error);
        return false;
      }
      if (r.value.error) toast(r.value.error);
      // The model already got it: in the composer too it would be sent twice.
      if (!r.value.removed) return false;
      // pi announces the new queue; the message goes to the composer at once so it can be edited.
      returnQueued(v, [item]);
      return true;
    },
    async abort(v) {
      const r = await call('turn.abort', { sessionId: v.id });
      if (!r.ok) toast(r.error);
    },
    async setModel(v, ref) {
      if (isLive(v)) {
        const r = await call('turn.setModel', { sessionId: v.id, model: ref });
        void sessions.refreshStats(v);
        if (!r.ok) return sessions.fail(v, r.error);
        v.state.value = r.value;
        v.t.value = { ...v.t.value, answeredBy: [] };
      }
      v.choice.value = { ...v.choice.value, model: ref };
    },
    async setEffort(v, level) {
      if (isLive(v)) {
        const r = await call('turn.setEffort', { sessionId: v.id, level });
        if (!r.ok) return sessions.fail(v, r.error);
        v.state.value = r.value;
      }
      v.choice.value = { ...v.choice.value, effort: level };
    },
    async respondUi(v, requestId, answer) {
      const r = await call('turn.respondUi', { sessionId: v.id, id: requestId, ...answer });
      if (r.ok) v.t.value = answerUi(v.t.value, requestId, answer);
      else toast(r.error);
    },
  };
  ctx.provide('agent', agent);
  ctx.register('ui.composer', 'lost-model', { place: 'above', order: 30, component: LostModel });
  ctx.register('ui.composer', 'model', { place: 'below', order: 70, component: ModelPicker });
  ctx.register('ui.composer', 'context', { place: 'below', order: 90, component: CtxMeter });
  ctx.register('ui.keys', 'stop', {
    combo: 'escape',
    order: 20,
    run: () => {
      const s = sessions.active.value;
      if (!isLive(s) || !s.busy.value) return false;
      void agent.abort(s);
      return true;
    },
  });
}
