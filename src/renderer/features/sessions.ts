/**
 * Core feature `session-log`: the session list (projects, branches), the active session, and one
 * view model per opened session. Bridge events feed the views: pi events are folded into the
 * transcript once per animation frame; when a turn settles the transcript is rebuilt from the
 * session's entries (which carry the entry ids that branching needs). pi's state and stats arrive
 * as `session.state` / `session.stats`; the list reloads on `sessions.changed` and after the
 * user's own actions. Only the most recently selected views keep their entries and transcript;
 * older idle ones are reloaded from the session file when selected again.
 *
 * Kernel events emitted: `pi/event` `{ view, event }`, `session/activated` `{ view }`,
 * `session/started` `{ view }`, `turn/settled` `{ view }`, `session/crashed` `{ view }`.
 */
import { batch, computed, signal } from '@preact/signals';
import type { OpenedSession, ProjectInfo, SessionRunStatus, SessionSummary } from '../../shared/api.ts';
import type { AppError } from '../../shared/errors.ts';
import type { PiEvent } from '../../shared/pi-types.ts';
import { call, onEvent } from '../bridge.ts';
import { L, T } from '../i18n.ts';
import type { FeatureContext, FeatureDef } from '../kernel.ts';
import { addLocal, appendEntries, applyEvent, applyEvents, emptyTranscript, fromEntries, lastEntryId, parseUserText, type EntryLog } from '../logic/transcript.ts';
import { isLive, type AdoptOptions, type LiveView, type SessionsService, type SessionView } from '../types.ts';
import { sidebarOpen, toast } from '../ui/state.ts';
import { G } from './groups.ts';

/** Views besides the active one that keep their entries and transcript in memory. */
const KEEP_LOADED = 8;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Creates an empty view model.
 * @param id Session id, or null for the draft.
 * @param project Project folder, or null for a folderless chat.
 * @returns The view.
 */
export function makeView(id: string | null, project: string | null): SessionView {
  const t = signal(emptyTranscript());
  const status = signal<SessionRunStatus>(id ? 'stopped' : 'idle');
  return {
    id,
    t,
    log: null,
    state: signal(null),
    stats: signal(null),
    commands: signal([]),
    status,
    busy: computed(() => status.value === 'streaming' || t.value.streaming),
    firstText: computed(() => {
      const first = t.value.items.find((i) => i.kind === 'user');
      return first?.kind === 'user' ? oneLine(first.text) : '';
    }),
    loaded: signal(id === null),
    loadError: signal(null),
    draft: signal(''),
    attachments: signal([]),
    project: signal(project),
  };
}

const nextFrame = (fn: () => void) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));

export const sessionLog: FeatureDef = {
  id: 'session-log',
  name: T('Журнал сессий', 'Session log'),
  group: G.core,
  required: true,
  deps: ['app-data'],
  desc: T('Сессии по проектам, ветки, активная сессия. События pi превращаются в транскрипт; после хода он перечитывается из записей сессии.',
    'Sessions by project, branches, the active session. pi events become the transcript; after a turn it is re-read from the session entries.'),
  apply(ctx: FeatureContext) {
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

    const view = (id: string): LiveView => {
      let v = views.get(id);
      if (!v) {
        const s = byId.value.get(id);
        v = makeView(id, s ? (s.kind === 'chat' ? null : s.project) : null) as LiveView;
        if (s) v.status.value = s.status;
        views.set(id, v);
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
        v.t.value = fromEntries(v.log.entries, v.log.leafId, options.prev);
        v.loaded.value = true;
        v.status.value = opened.state.isStreaming ? 'streaming' : 'idle';
        if (options.prefill) v.draft.value = parseUserText(options.prefill).text;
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
        const r = await call('sessions.open', { sessionId: id });
        if (!r.ok) v.loadError.value = r.error;
        else adopt(r.value, { project: v.project.value, prev: v.t.value });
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

    /** Forgets the views of sessions that no longer exist and drops them from the list. */
    function forget(ids: readonly string[]) {
      const gone = new Set(ids);
      batch(() => {
        for (const id of ids) {
          const v = views.get(id);
          if (!v) continue;
          views.delete(id);
          queues.delete(v);
          const at = recent.indexOf(v);
          if (at >= 0) recent.splice(at, 1);
        }
        list.value = list.value.filter((x) => !gone.has(x.id));
      });
    }

    /** Stops and forgets a session that never got a message (pi writes no file for it). */
    function dropIfEmpty(v: SessionView) {
      if (!isLive(v)) return;
      const s = byId.value.get(v.id);
      if (!s || s.persisted || v.t.value.items.some((i) => i.kind === 'user') || v.t.value.streaming || v.draft.value.trim()) return;
      void call('sessions.close', { sessionId: v.id });
      forget([v.id]);
    }

    /** Drops the entries and transcript of idle saved views beyond the most recent `KEEP_LOADED`; selecting one reloads it. */
    function evictOld() {
      for (const v of recent.slice(KEEP_LOADED + 1)) {
        if (v.id === activeId.value || !v.loaded.value || v.busy.value || opening.has(v.id) || queues.has(v)) continue;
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
          if (v && !(v.status.value === 'streaming' && s.status === 'idle')) v.status.value = s.status;
        }
      });
    }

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
        // The draft starts as a folderless chat; a group's + or New session opens it in a folder.
        await Promise.all([app.load(), refresh()]);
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
          // keep that folder a known project; otherwise as a Just chat.
          const keep = current.kind === 'project' && list.value.some((x) => x.kind === 'project' && x.project === current.project && !ids.includes(x.id));
          svc.newDraft(keep ? current.project : null);
        }
        const r = await call('sessions.delete', { sessionIds: [...ids] });
        // The backend announces the deletion with sessions.changed; dropping the rows now avoids a flash.
        if (r.ok) forget(ids);
        else toast(r.error);
      },
      async startIn(project) {
        const r = project ? await call('sessions.create', { projectPath: project }) : await call('sessions.createChat', {});
        if (!r.ok) {
          svc.fail(active.value, r.error);
          return null;
        }
        const v = adopt(r.value, { project });
        await refresh();
        svc.select(v.id);
        ctx.emit('session/started', { view: v });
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
        v.t.value = fromEntries(log.entries, log.leafId, v.t.value);
      },
      async refreshStats(v) {
        const r = await call('turn.stats', { sessionId: v.id });
        if (r.ok) v.stats.value = r.value;
      },
      fail(v: SessionView, error: AppError) {
        v.t.value = addLocal(v.t.value, (id) => ({ kind: 'error', id, error }));
      },
      project: (path) => (path ? projects.value.find((p) => p.path === path) : undefined),
    };
    ctx.provide('sessions', svc);

    const flushNow = (v: LiveView) => {
      const queue = queues.get(v);
      if (!queue) return;
      queues.delete(v);
      v.t.value = applyEvents(v.t.value, queue);
    };
    const flush = () => {
      flushScheduled = false;
      batch(() => { for (const v of [...queues.keys()]) flushNow(v); });
    };
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshSoon = () => {
      clearTimeout(listTimer);
      listTimer = setTimeout(() => void refresh(), 150);
    };

    ctx.effect(() => onEvent('pi.event', ({ sessionId, event }) => {
      const v = views.get(sessionId);
      if (!v) return;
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
        v.status.value = 'idle';
        void svc.rebuild(v).then(() => ctx.emit('turn/settled', { view: v }));
      } else if (event.type === 'extension_ui_request' && event.method === 'set_editor_text' && typeof event['text'] === 'string') v.draft.value = event['text'];
      ctx.emit('pi/event', { view: v, event });
    }));
    ctx.effect(() => onEvent('session.state', ({ sessionId, state }) => {
      const v = views.get(sessionId);
      if (v) v.state.value = state;
    }));
    ctx.effect(() => onEvent('session.stats', ({ sessionId, stats }) => {
      const v = views.get(sessionId);
      if (v) v.stats.value = stats;
    }));
    ctx.effect(() => onEvent('session.status', ({ sessionId, status }) => {
      const v = views.get(sessionId);
      if (v) v.status.value = status;
      const at = list.value.findIndex((s) => s.id === sessionId);
      const s = list.value[at];
      if (!s || s.status === status) return;
      const next = list.value.slice();
      next[at] = { ...s, status };
      list.value = next;
    }));
    ctx.effect(() => onEvent('session.replaced', ({ previousId, sessionId, reason }) => {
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
    }));
    ctx.effect(() => onEvent('pi.crashed', ({ sessionId, code, signal: sig }) => {
      const v = views.get(sessionId);
      if (!v) return;
      flushNow(v);
      v.status.value = 'stopped';
      // Settle the transcript: unfinished tool calls show as interrupted.
      v.t.value = applyEvent(v.t.value, { type: 'agent_settled', aborted: false }, Date.now());
      svc.fail(v, { code: 'pi-exited', message: `pi exited (${sig ?? `code ${code}`})`, detail: { code, signal: sig } });
      ctx.emit('session/crashed', { view: v });
    }));
    ctx.effect(() => onEvent('sessions.changed', refreshSoon));
    ctx.effect(() => () => clearTimeout(listTimer));
  },
};
