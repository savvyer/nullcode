import { modelRef, parseModelRef, type PromptAttachment } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import type { Context } from '../kernel.ts';
import { withPlainMentions } from '../logic/completer.ts';
import { answerUi, withQueued, type UserItem } from '../logic/transcript.ts';
import { isLive, type AgentService, type ComposerAttachment, type LiveView, type SessionView } from '../types.ts';
import { CtxMeter, LostModel, ModelPicker } from '../ui/composer.ts';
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
  const restore = (v: SessionView, text: string, attachments: ComposerAttachment[]) => {
    v.draft.value = withQueued([text], v.draft.value);
    v.attachments.value = [...attachments, ...v.attachments.value];
  };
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
    const lost = isLive(view) ? null : agent.lostModel(view);
    if (lost) {
      sessions.fail(view, { code: 'model-not-found', message: lost });
      restore(view, text, attachments);
      return false;
    }
    // Without a key the prompt would only fail in pi: show the key card without starting a session.
    const { provider } = parseModelRef(agent.effectiveModel(view));
    if (!app.keyFor(provider)) {
      sessions.fail(view, { code: 'no-api-key', message: `No API key for ${provider}`, detail: { provider } });
      restore(view, text, attachments);
      return false;
    }
    const sent = withPlainMentions(text, mentions);
    const message = asSent(sent, attachments);
    const v = isLive(view) ? view : await whileSending(view, message, () => sessions.startIn(view.project.value));
    if (!v) {
      restore(view, text, attachments);
      return false;
    }
    return whileSending(v, message, async () => {
      const ok = await prompt(v, sent, attachments, mentions);
      if (!ok) restore(v, text, attachments);
      return ok;
    });
  }
  async function prompt(v: LiveView, text: string, attachments: ComposerAttachment[], mentions: string[]): Promise<boolean> {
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
      return false;
    }
    if (r.value.disposition === 'handled') void sessions.refreshStats(v);
    ctx.emit('prompt/sent', { view: v });
    return true;
  }
  const agent: AgentService = {
    effectiveModel: (v) => {
      const m = v.state.value?.model;
      return m ? modelRef(m.provider, m.id) : v.choice.value.model ?? app.settings.value?.defaultModel ?? '';
    },
    lostModel(v) {
      const saved = sessions.summary(v.id)?.model;
      const own = v.choice.value.model ?? (saved && modelRef(saved.provider, saved.id));
      if (!own || (app.model(own) && app.keyFor(parseModelRef(own).provider))) return null;
      // A session that still runs on it lost nothing yet.
      return isLive(v) && (!v.state.value || agent.effectiveModel(v) === own) ? null : own;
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
      // pi announces the new queue; the text goes to the composer at once so it can be edited.
      v.draft.value = withQueued([item.text], v.draft.value);
      return true;
    },
    async abort(v) {
      const r = await call('turn.abort', { sessionId: v.id });
      if (!r.ok) toast(r.error);
    },
    async setModel(v, ref) {
      if (!isLive(v)) {
        v.choice.value = { ...v.choice.value, model: ref };
        return;
      }
      const r = await call('turn.setModel', { sessionId: v.id, model: ref });
      if (r.ok) {
        v.state.value = r.value;
        v.choice.value = { ...v.choice.value, model: ref };
      } else sessions.fail(v, r.error);
      void sessions.refreshStats(v);
    },
    async setEffort(v, level) {
      if (!isLive(v)) {
        v.choice.value = { ...v.choice.value, effort: level };
        return;
      }
      const r = await call('turn.setEffort', { sessionId: v.id, level });
      if (r.ok) {
        v.state.value = r.value;
        v.choice.value = { ...v.choice.value, effort: level };
      } else sessions.fail(v, r.error);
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
