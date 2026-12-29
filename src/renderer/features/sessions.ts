/**
 * pi events are folded into the transcript once per animation frame; when a turn settles the
 * transcript is rebuilt from the session's entries (which carry the entry ids that branching
 * needs). Only the most recently selected views keep their entries and transcript; older idle
 * ones are reloaded from the session file when selected again.
 */
import { batch, computed, signal } from '@preact/signals';
import type { OpenedSession, ProjectInfo, SessionRunStatus, SessionSummary } from '../../shared/api.ts';
import { ActivityTracker } from '../../shared/activity.ts';
import type { AppError } from '../../shared/errors.ts';
import { failedMcpServers } from '../../shared/mcp.ts';
import type { PiEvent } from '../../shared/pi-types.ts';
import { call, onEvent } from '../bridge.ts';
import { L } from '../i18n.ts';
import type { Context } from '../kernel.ts';
import { addLocal, appendEntries, applyEvent, applyEvents, emptyTranscript, fromEntries, lastEntryId, parseUserText, queuedItems, type EntryLog } from '../logic/transcript.ts';
import { isLive, type AdoptOptions, type LiveView, type SessionsService, type SessionView } from '../types.ts';
import { discard, keepUnsent, loadUnsent, returnQueued, settleSent } from '../unsent.ts';
import { sidebarOpen, toast, toldMcp } from '../ui/state.ts';

/** Views besides the active one that keep their entries and transcript in memory. */
const KEEP_LOADED = 8;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export function makeView(id: string | null, project: string | null): SessionView {
  const t = signal(emptyTranscript());
  const status = signal<SessionRunStatus>(id ? 'stopped' : 'idle');
  const activity: SessionView['activity'] = signal(null);
  const outgoing: SessionView['outgoing'] = signal(null);
  return {
    id,
    t,
    log: null,
    state: signal(null),
    stats: signal(null),
    commands: signal([]),
    status,
    activity,
    tracker: new ActivityTracker(),
    sending: signal(false),
    sent: signal([]),
    outgoing,
    busy: computed(() => status.value === 'streaming' || t.value.streaming || activity.value?.kind === 'compacting'),
    firstText: computed(() => {
      const first = t.value.items.find((i) => i.kind === 'user');
      return oneLine((first?.kind === 'user' ? first.text : outgoing.value?.text) ?? '');
    }),
    loaded: signal(id === null),
    loadError: signal(null),
    draft: signal(''),
    attachments: signal([]),
    project: signal(project),
    choice: signal({}),
  };
}

const nextFrame = (fn: () => void) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));

export function sessionLog(ctx: Context): void {
  const app = ctx.need('app');
  const list = signal<SessionSummary[]>([]);
  const projects = signal<ProjectInfo[]>([]);
  const listed = signal(false);
  const activeId = signal<string | null>(null);
  const views = new Map<string, LiveView>();
  /** Live views by last selection, most recent first. */
  const recent: LiveView[] = [];
  const draft = makeView(null, null);
  const byId = computed(() => new Map(list.value.map((s) => [s.id, s])));
  const opening = new Map<string, Promise<void>>();
  const queues = new Map<LiveView, Array<[PiEvent, number]>>();
  let flushScheduled = false;
  /** What ended in a view since its session began to open: the answer may still call it running. */
  const ended = new WeakMap<LiveView, { turn: boolean; compaction: boolean }>();

  const view = (id: string): LiveView => {
    let v = views.get(id);
    if (!v) {
      const s = byId.value.get(id);
      v = makeView(id, s ? (s.kind === 'nofolder' ? null : s.project) : null) as LiveView;
      if (s) v.status.value = s.status;
      views.set(id, v);
      keepUnsent(v);
    }
    return v;
  };
  const active = computed<SessionView>(() => {
    const id = activeId.value;
    return id ? view(id) : draft;
  });

  async function loadExtras(v: LiveView) {
    const id = v.id;
    const [commands, stats] = await Promise.all([call('turn.commands', { sessionId: id }), call('turn.stats', { sessionId: id })]);
    if (commands.ok) v.commands.value = commands.value;
    if (stats.ok) v.stats.value = stats.value;
  }

  function adopt(opened: OpenedSession, options: AdoptOptions): LiveView {
    const v = view(opened.sessionId);
    batch(() => {
      v.project.value = options.project;
      v.state.value = opened.state;
      v.log = { entries: opened.entries, leafId: opened.leafId };
      v.t.value = { ...fromEntries(v.log.entries, v.log.leafId, options.prev, opened.state.isStreaming), queued: queuedItems(opened.queued) };
      ctx.emit('items/rebuilt', { view: v, log: v.log });
      v.tracker.resume({ working: opened.state.isStreaming, compacting: opened.state.isCompacting, context: v.t.value.request?.tokens ?? 0 }, Date.now());
      v.activity.value = v.tracker.value;
      v.loaded.value = true;
      v.status.value = opened.state.isStreaming ? 'streaming' : 'idle';
      if (options.prefill) v.draft.value = parseUserText(options.prefill).text;
      settleSent(v, opened.entries, !opened.state.isStreaming && !opened.prompting);
    });
    void loadExtras(v);
    return v;
  }

  function open(v: LiveView): Promise<void> {
    const id = v.id;
    const pending = opening.get(id);
    if (pending) return pending;
    const run = (async () => {
      v.loadError.value = null;
      const over = { turn: false, compaction: false };
      ended.set(v, over);
      const r = await call('sessions.open', { sessionId: id });
      if (!r.ok) {
        v.loadError.value = r.error;
        // Its chat can be read all the same.
        const saved = await call('sessions.saved', { sessionId: id });
        if (saved.ok) {
          v.t.value = fromEntries(saved.value.entries, saved.value.leafId);
          settleSent(v, saved.value.entries, true);
        }
        return;
      }
      const stale = r.value.state.isStreaming && over.turn;
      if (stale) r.value.state.isStreaming = false;
      if (over.compaction) r.value.state.isCompacting = false;
      adopt(r.value, { project: v.project.value, prev: v.t.value });
      if (stale) await svc.rebuild(v);
    })().finally(() => opening.delete(id));
    opening.set(id, run);
    return run;
  }

  /** Fetches the entries appended since the view's log ends (all of them when it has none or pi does not know its last id). */
  async function fetchLog(v: LiveView): Promise<EntryLog | null> {
    const since = lastEntryId(v.log);
    if (since && v.log) {
      const delta = await call('sessions.entries', { sessionId: v.id, since });
      if (delta.ok) return appendEntries(v.log, delta.value);
    }
    const full = await call('sessions.entries', { sessionId: v.id });
    return full.ok ? full.value : null;
  }

  function forget(ids: readonly string[]) {
    const gone = new Set(ids);
    batch(() => {
      for (const id of ids) {
        const v = views.get(id);
        if (!v) continue;
        views.delete(id);
        queues.delete(v);
        discard([...v.attachments.value, ...v.sent.value.flatMap((m) => m.attachments)]);
        const at = recent.indexOf(v);
        if (at >= 0) recent.splice(at, 1);
      }
      list.value = list.value.filter((x) => !gone.has(x.id));
    });
  }

  /** The draft, or a session that has no message and none on its way. */
  const isBlank = (v: SessionView): boolean => !isLive(v)
    || !(byId.value.get(v.id)?.persisted || v.sending.value || v.busy.value || v.t.value.items.some((i) => i.kind === 'user'));

  /** Stops and forgets a session that never got a message (pi writes no file for it). */
  function dropIfEmpty(v: SessionView) {
    if (!isLive(v) || !byId.value.has(v.id) || !isBlank(v) || v.draft.value.trim() || v.attachments.value.length > 0 || v.sent.value.length > 0) return;
    void call('sessions.close', { sessionId: v.id });
    forget([v.id]);
  }

  /** Drops the entries and transcript of idle saved views beyond the most recent `KEEP_LOADED`; selecting one reloads it. */
  function evictOld() {
    for (const v of recent.slice(KEEP_LOADED + 1)) {
      if (v.id === activeId.value || !v.loaded.value || v.busy.value || v.t.value.queued.length > 0 || opening.has(v.id) || queues.has(v)) continue;
      if (!byId.value.get(v.id)?.persisted) continue;
      const t = v.t.value;
      batch(() => {
        v.log = null;
        v.t.value = { ...emptyTranscript(), thinkDur: t.thinkDur, compactedTo: t.compactedTo, seq: t.seq };
        v.loaded.value = false;
      });
    }
  }

  /** Calls of `refresh` in flight are numbered; a reply older than the last applied one is dropped. */
  let listSeq = 0;
  let listApplied = 0;
  async function refresh() {
    const seq = ++listSeq;
    const r = await call('sessions.list');
    if (!r.ok || seq < listApplied) return;
    listApplied = seq;
    batch(() => {
      list.value = r.value.sessions;
      projects.value = r.value.projects;
      listed.value = true;
      for (const s of r.value.sessions) {
        const v = views.get(s.id);
        if (v && !(v.status.value === 'streaming' && (s.status === 'idle' || s.status === 'background'))) v.status.value = s.status;
      }
    });
  }

  /** Counts `select`: whether the user went elsewhere during a call. */
  let selections = 0;
  const svc: SessionsService = {
    list,
    listed,
    projects,
    byId,
    activeId,
    draft,
    active,
    view,
    summary: (id) => (id ? byId.value.get(id) : undefined),
    title(id) {
      const s = id ? byId.value.get(id) : undefined;
      if (s?.title) return oneLine(s.title);
      return (id ? views.get(id)?.firstText.value : '') || L('Новая сессия', 'New session');
    },
    select(id) {
      selections++;
      flush();
      const prev = active.value;
      if (prev.id !== id) dropIfEmpty(prev);
      activeId.value = id;
      sidebarOpen.value = false;
      const v = active.value;
      if (isLive(v)) {
        const at = recent.indexOf(v);
        if (at >= 0) recent.splice(at, 1);
        recent.unshift(v);
        evictOld();
        if (!v.loaded.value) void open(v);
      }
      ctx.emit('session/activated', { view: v });
    },
    refresh,
    async init() {
      // The draft starts without a folder; a group's + or New session opens it in a folder.
      await Promise.all([app.load(), refresh(), loadUnsent()]);
      for (const v of [draft, ...views.values()]) keepUnsent(v);
    },
    async newSession() {
      const r = await call('projects.pick');
      if (!r.ok) {
        toast(r.error);
        return;
      }
      if (!r.value) return;
      await refresh();
      await svc.startIn(r.value.path);
    },
    newDraft(project) {
      draft.project.value = project;
      svc.select(null);
    },
    async rename(id, name) {
      const r = await call('sessions.rename', { sessionId: id, name });
      if (!r.ok) toast(r.error);
      // An unsaved session has no file whose change would announce the new name.
      await refresh();
    },
    async remove(ids) {
      const current = activeId.value ? byId.value.get(activeId.value) : undefined;
      if (current && ids.includes(current.id)) {
        // The draft takes the place of a deleted active session, in its folder while other sessions
        // keep that folder a known project; otherwise without a folder.
        const keep = current.kind === 'project' && list.value.some((x) => x.kind === 'project' && x.project === current.project && !ids.includes(x.id));
        svc.newDraft(keep ? current.project : null);
      }
      const r = await call('sessions.delete', { sessionIds: [...ids] });
      // The backend announces the deletion with sessions.changed; dropping the rows now avoids a flash.
      if (r.ok) forget(ids);
      else toast(r.error);
    },
    async startIn(project) {
      const from = active.value;
      const at = selections;
      const blank = isBlank(from);
      const picked = blank ? from.choice.value : {};
      // A session whose model is gone moves on the one that answers instead.
      const agent = ctx.need('agent');
      const choice = isLive(from) && picked.model && agent.lostModel(from) ? { ...picked, model: agent.effectiveModel(from) } : picked;
      const r = project ? await call('sessions.create', { projectPath: project, ...choice }) : await call('sessions.createNoFolder', choice);
      if (!r.ok) {
        svc.fail(from, r.error);
        return null;
      }
      const v = adopt(r.value, { project });
      v.choice.value = choice;
      // Used up: the next new session starts from the defaults again.
      if (from.choice.value === picked) from.choice.value = {};
      await refresh();
      const stayed = selections === at;
      if (stayed) {
        batch(() => {
          // What was typed for the empty chat, also while pi started, belongs to its session.
          if (isBlank(from)) {
            v.draft.value = from.draft.value;
            v.attachments.value = from.attachments.value;
            from.draft.value = '';
            from.attachments.value = [];
          }
          svc.select(v.id);
        });
      }
      ctx.emit('session/started', { view: v });
      if (blank && stayed) {
        // Picked while pi started: also for this session, not for the next new one.
        const { model, effort } = from.choice.value;
        from.choice.value = {};
        if (model && model !== picked.model) await agent.setModel(v, model);
        if (effort && effort !== picked.effort) await agent.setEffort(v, effort);
      }
      return v;
    },
    adopt,
    async reopen(v) {
      v.loaded.value = false;
      await open(v);
    },
    async rebuild(v) {
      const log = await fetchLog(v);
      if (!log || v.t.value.streaming) return;
      v.log = log;
      batch(() => {
        v.t.value = fromEntries(log.entries, log.leafId, v.t.value);
        ctx.emit('items/rebuilt', { view: v, log });
        settleSent(v, log.entries, false);
      });
    },
    async refreshStats(v) {
      const r = await call('turn.stats', { sessionId: v.id });
      if (r.ok) v.stats.value = r.value;
    },
    fail(v: SessionView, error: AppError) {
      const before = v.t.value.items;
      const last = before.at(-1);
      const same = (e: AppError | null | undefined) => e?.code === error.code && e.message === error.message;
      if (same(v.loadError.value) || (last?.kind === 'error' && same(last.error))) return;
      v.t.value = addLocal(v.t.value, (id) => ({ kind: 'error', id, error }));
      ctx.emit('items/added', { view: v, before, at: Date.now() });
    },
    project: (path) => (path ? projects.value.find((p) => p.path === path) : undefined),
  };
  ctx.provide('sessions', svc);

  const flushNow = (v: LiveView) => {
    const queue = queues.get(v);
    if (!queue) return;
    queues.delete(v);
    const before = v.t.value.items;
    v.t.value = applyEvents(v.t.value, queue);
    for (const [event, at] of queue) v.tracker.apply(event, at);
    v.activity.value = v.tracker.value;
    ctx.emit('items/added', { view: v, before, at: queue[0]![1] });
  };
  /** pi's queue dies with its process: what it held goes back to the composer. */
  const emptyQueue = (v: LiveView) => {
    const { queued } = v.t.value;
    if (queued.length === 0) return;
    returnQueued(v, queued);
    v.t.value = { ...v.t.value, queued: [] };
  };
  const flush = () => {
    flushScheduled = false;
    batch(() => { for (const v of [...queues.keys()]) flushNow(v); });
  };
  // A covered window draws no frames: what came meanwhile is applied before anyone tells whether the user sees it
  // (here and in `select`).
  window.addEventListener('focus', flush);
  window.addEventListener('blur', flush);
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshSoon = () => {
    clearTimeout(listTimer);
    listTimer = setTimeout(() => void refresh(), 150);
  };

  onEvent('pi.event', ({ sessionId, event }) => {
    const v = views.get(sessionId);
    if (!v) return;
    if (event.type === 'extension_ui_request' && event.method === 'notify') {
      const servers = failedMcpServers(event.message ?? '').join();
      if (servers && servers === toldMcp.value) return;
      if (servers) toldMcp.value = servers;
    }
    const queue = queues.get(v) ?? [];
    queue.push([event, Date.now()]);
    queues.set(v, queue);
    if (!flushScheduled) {
      flushScheduled = true;
      nextFrame(flush);
    }
    if (event.type === 'agent_start') v.status.value = 'streaming';
    else if (event.type === 'agent_settled') {
      flushNow(v);
      const over = ended.get(v);
      if (over) over.turn = true;
      v.status.value = 'idle';
      void svc.rebuild(v).then(() => ctx.emit('turn/settled', { view: v }));
    } else if (event.type === 'compaction_end') {
      const over = ended.get(v);
      if (over) over.compaction = true;
    } else if (event.type === 'extension_ui_request' && event.method === 'set_editor_text' && typeof event['text'] === 'string') v.draft.value = event['text'];
    ctx.emit('pi/event', { view: v, event });
  });
  onEvent('session.state', ({ sessionId, state }) => {
    const v = views.get(sessionId);
    if (v) v.state.value = state;
  });
  onEvent('session.stats', ({ sessionId, stats }) => {
    const v = views.get(sessionId);
    if (v) v.stats.value = stats;
  });
  onEvent('session.status', ({ sessionId, status }) => {
    const v = views.get(sessionId);
    if (v) v.status.value = status;
    if (v && (status === 'stopped' || status === 'starting')) {
      // A process stopped on purpose ends what it did without an event.
      flushNow(v);
      emptyQueue(v);
      v.tracker.reset();
      v.activity.value = null;
    }
    const at = list.value.findIndex((s) => s.id === sessionId);
    const s = list.value[at];
    if (!s || s.status === status) return;
    const next = list.value.slice();
    next[at] = { ...s, status };
    list.value = next;
  });
  onEvent('session.replaced', ({ previousId, sessionId, reason }) => {
    // Fork and clone are user actions that reload the list themselves; a restart re-creates an
    // unsaved session under a new id, which no file change announces.
    if (reason !== 'restart') return;
    const v = views.get(previousId);
    if (v) {
      views.delete(previousId);
      v.id = sessionId;
      views.set(sessionId, v);
    }
    if (activeId.value === previousId) activeId.value = sessionId;
    refreshSoon();
  });
  onEvent('pi.crashed', ({ sessionId, code, signal: sig, working }) => {
    const v = views.get(sessionId);
    if (!v) return;
    flushNow(v);
    // An idle session loses nothing: its pi starts again with the next message.
    const idle = !working && !v.busy.value && !v.sending.value && v.t.value.queued.length === 0;
    emptyQueue(v);
    v.status.value = 'stopped';
    if (idle) return;
    // Settle the transcript: unfinished tool calls show as interrupted.
    v.t.value = applyEvent(v.t.value, { type: 'agent_settled', aborted: false }, Date.now());
    v.tracker.reset();
    v.activity.value = null;
    svc.fail(v, { code: 'pi-exited', message: `pi exited (${sig ?? `code ${code}`})`, detail: { code, signal: sig } });
    ctx.emit('session/crashed', { view: v });
  });
  onEvent('sessions.changed', refreshSoon);
}
