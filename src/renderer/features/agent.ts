/**
 * Core feature `agent-loop`: sending prompts (starting the session of the draft first), queueing
 * while the agent works (the main process queues a prompt as a follow-up while pi streams),
 * stopping (also with Esc), model and effort changes (also saved as defaults), extension dialog
 * answers, and the model / effort / context controls under the input.
 *
 * Waterfall hook `prompt/send` `{ view, text, attachments }`: features may rewrite the prompt or
 * short-circuit it before it reaches pi.
 */
import { modelRef, parseModelRef, type PromptAttachment } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import { T } from '../i18n.ts';
import type { FeatureDef } from '../kernel.ts';
import { addLocal, answerUi } from '../logic/transcript.ts';
import { isLive, type AgentService, type ComposerAttachment, type SessionView } from '../types.ts';
import { CtxMeter, EffortPicker, ModelPicker } from '../ui/composer.ts';
import { toast } from '../ui/state.ts';
import { G } from './groups.ts';

export const agentLoop: FeatureDef = {
  id: 'agent-loop',
  name: T('Агентный цикл', 'Agent loop'),
  group: G.core,
  required: true,
  deps: ['commands'],
  desc: T('Отправка сообщений в pi (ход идёт в pi: ответ модели и вызовы инструментов), очередь во время хода, остановка, модель, уровень усилий и индикатор контекста. Хук prompt/send.',
    'Sends messages to pi (the turn runs in pi: model replies and tool calls), queues while a turn runs, stops, model, effort and the context meter. Hook prompt/send.'),
  apply(ctx) {
    const app = ctx.need('app');
    const sessions = () => ctx.need('sessions');
    const restore = (v: SessionView, text: string, attachments: ComposerAttachment[]) => {
      if (!v.draft.value.trim()) v.draft.value = text;
      if (v.attachments.value.length === 0) v.attachments.value = attachments;
    };
    const agent: AgentService = {
      effectiveModel: (v) => {
        const m = v.state.value?.model;
        return m ? modelRef(m.provider, m.id) : app.settings.value?.defaultModel ?? '';
      },
      async send(view, text, attachments, mentions) {
        // Without a key the prompt would only fail in pi: show the key card without starting a session.
        const { provider } = parseModelRef(agent.effectiveModel(view));
        if (!app.keyFor(provider)) {
          sessions().fail(view, { code: 'no-api-key', message: `No API key for ${provider}`, detail: { provider } });
          restore(view, text, attachments);
          return false;
        }
        const v = isLive(view) ? view : await sessions().startIn(view.project.value);
        if (!v) {
          restore(view, text, attachments);
          return false;
        }
        const list: PromptAttachment[] = [
          ...attachments.map((a): PromptAttachment => (a.kind === 'upload' ? { kind: 'upload', token: a.token } : a.kind === 'element' ? { kind: 'element', token: a.token, ...(a.comment ? { comment: a.comment } : {}) } : { kind: 'chat', sessionId: a.sessionId })),
          ...mentions.map((path): PromptAttachment => ({ kind: 'file', path })),
        ];
        return ctx.waterfall('prompt/send', { view: v, text, attachments: list }, async ({ view: target, text: message, attachments: atts, worktree }) => {
          const r = await call('turn.prompt', { sessionId: target.id, text: message, ...(atts.length ? { attachments: atts } : {}), ...(worktree ? { worktree } : {}) });
          if (!r.ok) {
            sessions().fail(target, r.error);
            restore(target, message, attachments);
            return false;
          }
          if (r.value.disposition === 'queued') target.t.value = addLocal(target.t.value, (id) => ({ kind: 'notice', id, code: 'queued', tone: 'info', data: {} }));
          if (r.value.disposition === 'handled') void sessions().refreshStats(target);
          return true;
        });
      },
      async abort(v) {
        const r = await call('turn.abort', { sessionId: v.id });
        if (!r.ok) toast(r.error);
      },
      async setModel(v, ref) {
        await app.setSettings({ defaultModel: ref });
        if (!isLive(v)) return;
        const r = await call('turn.setModel', { sessionId: v.id, model: ref });
        if (r.ok) v.state.value = r.value;
        else sessions().fail(v, r.error);
        void sessions().refreshStats(v);
      },
      async setEffort(v, level) {
        await app.setSettings({ defaultEffort: level });
        if (!isLive(v)) return;
        const r = await call('turn.setEffort', { sessionId: v.id, level });
        if (r.ok) v.state.value = r.value;
        else sessions().fail(v, r.error);
      },
      async respondUi(v, requestId, answer) {
        const r = await call('turn.respondUi', { sessionId: v.id, id: requestId, ...answer });
        if (r.ok) v.t.value = answerUi(v.t.value, requestId, answer);
        else toast(r.error);
      },
    };
    ctx.provide('agent', agent);
    ctx.register('ui.composer', 'model', { place: 'below', order: 10, component: ModelPicker });
    ctx.register('ui.composer', 'effort', { place: 'below', order: 20, component: EffortPicker });
    ctx.register('ui.composer', 'context', { place: 'below', order: 90, component: CtxMeter });
    ctx.register('ui.keys', 'stop', {
      combo: 'escape',
      order: 20,
      run: () => {
        const s = sessions().active.value;
        if (!isLive(s) || !s.busy.value) return false;
        void agent.abort(s);
        return true;
      },
    });
  },
};
