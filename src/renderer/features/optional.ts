/**
 * Optional features (each can be switched off in Settings → Features): keys, agent settings,
 * compaction, checkpoints, tool cards, the changes panel, search, branches, copy, context files,
 * project trust, extension dialogs, subagents, the task list, worktrees, unread replies.
 */
import { effect, signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import type { CheckpointContent } from '../../shared/api.ts';
import type { Result } from '../../shared/errors.ts';
import { CHECKPOINT_ENTRY, REVERT_ENTRY, type CheckpointInfo } from '../../shared/checkpoints.ts';
import { RESULT_MESSAGE, type SubagentSnapshot } from '../../shared/subagents.ts';
import { EMPTY_BROWSER_STATE, type BrowserState } from '../../shared/browser.ts';
import { TASK_TOOLS, type Task } from '../../shared/tasks.ts';
import { splitQuery } from '../../shared/fuzzy.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { L, locale, T, tx } from '../i18n.ts';
import type { FeatureDef } from '../kernel.ts';
import { baseName, mentionedPaths, parentOf, visibleEntries } from '../logic/completer.ts';
import { errorText } from '../logic/errors.ts';
import { fmtWhen } from '../logic/format.ts';
import { favoriteModels, loadUsage, recordUse, type ModelUsage } from '../logic/favorites.ts';
import type { Item } from '../logic/transcript.ts';
import { markRead, markUnread, pruneUnread } from '../logic/unread.ts';
import { isLive, type CheckpointsService, type Completer, type Completion, type ItemProps, type LiveView, type SessionView, type SubagentsService } from '../types.ts';
import { BrowserPanel, BrowserSettings } from '../ui/browser.ts';
import { ChangesPanel } from '../ui/changes.ts';
import { AttachButton, attachmentId } from '../ui/composer.ts';
import { IC } from '../ui/icons.ts';
import { CompactionItemView, ExtUiItemView, OpenKeysAction, ToolItemView } from '../ui/items.ts';
import { SearchModal, trustAsk, TrustModal } from '../ui/modals.ts';
import { SUBAGENT_PANEL, SubagentCard, SubagentPanel, SubagentResultView } from '../ui/subagents.ts';
import { TaskCallView, TaskListSlot } from '../ui/tasks.ts';
import { WORKTREE_PREF_KEY, worktreePref, WorktreeToggle } from '../ui/worktree.ts';
import { AgentSettingsSection, FirstRunCard, KeysSettings, SystemCards } from '../ui/settings.ts';
import { MOD, openPanel, panel, panelOpen, persist, searchOpen, toast } from '../ui/state.ts';
import { store } from '../store.ts';
import { CopyButton } from '../ui/widgets.ts';
import { G } from './groups.ts';

/** Old file contents kept for the changes panel (most recently used last). */
const CONTENT_CACHE = 20;

export const credentials: FeatureDef = {
  id: 'credentials',
  name: T('Провайдеры', 'Providers'),
  group: G.core,
  deps: ['settings', 'agent-loop'],
  desc: T('Раздел настроек с API-ключами и карточка первого запуска. Ключи хранятся в системном хранилище секретов и передаются pi при запуске, не попадая на диск в открытом виде.',
    'Settings section for API keys and the first-run card. Keys live in the OS secret store and are handed to pi at launch without touching disk in plain text.'),
  apply(ctx) {
    ctx.register('ui.settings', 'keys', { order: 15, label: T('Провайдеры', 'Providers'), component: KeysSettings });
    ctx.register('ui.empty', 'first-run', { order: 10, component: FirstRunCard });
    ctx.register('ui.errorActions', 'open-keys', { component: OpenKeysAction });
  },
};

export const piSettings: FeatureDef = {
  id: 'pi-settings',
  name: T('Настройки агента', 'Agent settings'),
  group: G.core,
  deps: ['settings', 'agent-loop'],
  desc: T('Раздел «Агент»: модель по умолчанию и настройки pi (сжатие, повторы, оболочка, code mode). Приложение записывает их в settings.json папки pi внутри своей папки данных.',
    'The Agent section: the default model and pi settings (compaction, retries, shell, code mode). The app writes them to settings.json in the pi folder inside its data folder.'),
  apply(ctx) {
    ctx.register('ui.settings', 'agent', { order: 18, label: T('Агент', 'Agent'), component: AgentSettingsSection });
    ctx.register('ui.empty', 'system', { order: 20, component: SystemCards });
  },
};

export const compaction: FeatureDef = {
  id: 'compaction',
  name: T('Сжатие контекста', 'Compaction'),
  group: G.agent,
  deps: ['agent-loop'],
  desc: T('Разделитель «Контекст сжат» со сводкой и команда /compact. Само сжатие делает pi: вручную и автоматически у предела окна.', 'The "Context compacted" divider with its summary and the /compact command. pi does the compaction: manually and automatically near the window limit.'),
  apply(ctx) {
    ctx.register('ui.items', 'compaction', CompactionItemView);
    ctx.register('commands', '/compact', {
      desc: T('Сжать контекст в сводку: /compact [что сохранить]', 'Compact the context into a summary: /compact [what to keep]'),
      async run(s, args) {
        if (!isLive(s)) return;
        // The context meter updates from the `session.stats` that follows the compaction.
        const r = await call('turn.compact', { sessionId: s.id, ...(args ? { instructions: args } : {}) });
        if (!r.ok && r.error.code !== 'pi-error') ctx.need('sessions').fail(s, r.error);
      },
    });
  },
};

export const checkpoints: FeatureDef = {
  id: 'checkpoints',
  name: T('Снимки файлов', 'File checkpoints'),
  group: G.agent,
  deps: ['agent-loop'],
  desc: T('Снимки, которые расширение pi делает перед edit и write, и откат последней правки файла без git.', 'Snapshots the pi extension takes before edit and write, and reverting the last change of a file without git.'),
  apply(ctx) {
    const lists = viewState(() => signal<CheckpointInfo[] | null>(null));
    const contents = new Map<string, CheckpointContent>();
    const timers = new Map<LiveView, ReturnType<typeof setTimeout>>();
    const svc: CheckpointsService = {
      list: lists,
      async refresh(v) {
        const r = await call('checkpoints.list', { sessionId: v.id });
        if (r.ok) lists(v).value = r.value;
      },
      revert: (v, path, force) => call('checkpoints.revert', { sessionId: v.id, path, ...(force ? { force: true } : {}) }),
      async content(v, checkpointId) {
        const known = contents.get(checkpointId);
        if (known) {
          contents.delete(checkpointId);
          contents.set(checkpointId, known);
          return { ok: true, value: known };
        }
        const r = await call('checkpoints.content', { sessionId: v.id, checkpointId });
        if (r.ok) {
          contents.set(checkpointId, r.value);
          for (const old of contents.keys()) {
            if (contents.size <= CONTENT_CACHE) break;
            contents.delete(old);
          }
        }
        return r;
      },
    };
    ctx.provide('checkpoints', svc);
    const soon = (v: LiveView) => {
      if (lists(v).value === null) return;
      clearTimeout(timers.get(v));
      timers.set(v, setTimeout(() => void svc.refresh(v), 200));
    };
    ctx.on('pi/event', ({ view, event }) => {
      if (event.type !== 'entry_appended') return;
      const entry = event.entry;
      if (entry.type === 'custom' && 'customType' in entry && (entry.customType === CHECKPOINT_ENTRY || entry.customType === REVERT_ENTRY)) soon(view);
    });
    ctx.on('turn/settled', ({ view }) => soon(view));
    ctx.effect(() => () => { for (const t of timers.values()) clearTimeout(t); });
  },
};

export const toolCards: FeatureDef = {
  id: 'ui-tool-cards',
  name: T('Карточки инструментов', 'Tool cards'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Сворачиваемые карточки вызовов: статус, время, вывод, дифф правки, содержимое записи. Без этой функции вызовы видны служебными строками.', 'Collapsible call cards: status, time, output, edit diffs, written content. Without it, calls show as plain service lines.'),
  apply(ctx) {
    ctx.register('ui.items', 'tool', ToolItemView);
  },
};

export const diffPanel: FeatureDef = {
  id: 'ui-diff',
  name: T('Панель изменений', 'Changes panel'),
  group: G.ui,
  // Checkpoints are optional: without them the panel lists edit and write calls and cannot revert.
  deps: ['ui-shell'],
  desc: T('Вкладка «Изменения»: файлы, которые правил агент, дифф последней правки и откат по снимку. Разворачивается на весь экран.', 'The Changes tab: files the agent changed, the diff of the last change and revert from the checkpoint. Expands to full screen.'),
  apply(ctx) {
    ctx.register('ui.panels', 'diff', { label: T('Изменения', 'Changes'), icon: IC.diff, order: 10, component: ChangesPanel });
  },
};

export const subagentsFeature: FeatureDef = {
  id: 'subagents',
  name: T('Субагенты', 'Subagents'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Карточка субагента в чате, его ответ и правая панель с перепиской, где субагенту можно написать или остановить его. Глубина вложенности — в Настройки → Агент.',
    'The subagent card in the chat, its reply, and the right panel with its transcript, where you can write to it or stop it. Nesting depth is in Settings → Agent.'),
  apply(ctx) {
    const snaps = viewState(() => signal(new Map<string, SubagentSnapshot>()));
    /** Views with snapshots, by session id, so a stopped session's can be dropped. */
    const withSnaps = new Map<string, SessionView>();
    const put = (view: SessionView, list: SubagentSnapshot[]) => {
      if (view.id) withSnaps.set(view.id, view);
      const next = new Map(snaps(view).value);
      for (const s of list) next.set(s.id, s);
      snaps(view).value = next;
    };
    const apply = (view: SessionView, r: Result<SubagentSnapshot>) => {
      if (r.ok) put(view, [r.value]);
      else toast(r.error);
      return r.ok;
    };
    const service: SubagentsService = {
      of: snaps,
      async stop(view, id) {
        apply(view, await call('subagents.stop', { sessionId: view.id, id }));
      },
      async send(view, id, message) {
        return apply(view, await call('subagents.send', { sessionId: view.id, id, message }));
      },
    };
    ctx.provide('subagents', service);
    ctx.on('pi/event', ({ view, event }) => {
      if (event.type === 'subagent') put(view, [event.snapshot]);
    });
    // Subagents live in the session's pi process: when it stops or restarts they are gone.
    ctx.effect(() => onEvent('session.status', ({ sessionId, status }) => {
      const view = withSnaps.get(sessionId);
      if (view && (status === 'stopped' || status === 'starting')) {
        withSnaps.delete(sessionId);
        snaps(view).value = new Map();
      }
    }));
    // Snapshots sent before this view existed (a reloaded window) come from the process.
    ctx.on('session/activated', ({ view }) => {
      if (!isLive(view) || snaps(view).value.size > 0) return;
      void call('subagents.list', { sessionId: view.id }).then((r) => { if (r.ok && r.value.length) put(view, r.value); });
    });
    ctx.register('ui.items', 'tool:subagent', SubagentCard);
    ctx.register('ui.items', `custom:${RESULT_MESSAGE}`, SubagentResultView);
    ctx.register('ui.panels', SUBAGENT_PANEL, { label: T('Субагент', 'Subagent'), icon: IC.term, tab: false, component: SubagentPanel });
  },
};

export const browserFeature: FeatureDef = {
  id: 'browser',
  name: T('Встроенный браузер', 'Built-in browser'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Вкладка «Браузер»: страницы во вкладках сессии с отдельным профилем в памяти, эмуляция устройств, выбор элемента кликом прямо в поле ввода (⇧⌘S). Агент работает там же через инструменты browser_* (Настройки → Браузер). Выключение функции выключает и их.',
    'The Browser tab: pages in the session\'s tabs with a separate in-memory profile, device emulation, picking an element by click straight into the composer (⇧⌘S). The agent works there too through the browser_* tools (Settings → Browser). Switching the feature off turns them off too.'),
  apply(ctx) {
    const states = viewState(() => signal<BrowserState>({ ...EMPTY_BROWSER_STATE }));
    const fetched = viewState(() => ({ done: false }));
    /** The agent opened a page while another panel was shown. */
    const dot = signal(false);
    ctx.provide('browser', { of: states });
    ctx.effect(() => onEvent('browser.state', ({ sessionId, state, agentOpened }) => {
      const sv = ctx.need('sessions');
      states(sv.view(sessionId)).value = state;
      if (!agentOpened || sv.activeId.value !== sessionId) return;
      if (!panelOpen.value) openPanel('browser');
      else if (panel.value !== 'browser') dot.value = true;
    }));
    // A picked element goes straight into the session's composer, as a chip with all its context.
    ctx.effect(() => onEvent('browser.picked', ({ sessionId, element }) => {
      const view = ctx.need('sessions').view(sessionId);
      view.attachments.value = [...view.attachments.value, { id: attachmentId(), kind: 'element', token: element.token, name: element.label, url: element.url }];
    }));
    ctx.effect(() => { if (panelOpen.value && panel.value === 'browser') dot.value = false; });
    // Tabs that exist from before this view (a reloaded window) come from the main process.
    ctx.on('session/activated', ({ view }) => {
      if (!isLive(view) || fetched(view).done) return;
      fetched(view).done = true;
      void call('browser.state', { sessionId: view.id }).then((r) => { if (r.ok) states(view).value = r.value; });
    });
    ctx.register('ui.settings', 'browser', { order: 19, label: T('Браузер', 'Browser'), component: BrowserSettings });
    // The tools live in the main process, which does not know the renderer's features: without
    // the panel the agent would drive pages nobody sees. Unload runs only when the user switches
    // the feature (or a dependency) off, not when the window closes.
    ctx.effect(() => () => void call('agentSettings.set', { browserTools: false }).then((r) => { if (!r.ok) toast(r.error); }));
    ctx.register('ui.panels', 'browser', { label: T('Браузер', 'Browser'), icon: IC.globe, order: 20, component: BrowserPanel, dot: () => dot.value });
    ctx.register('ui.keys', 'browser-pick', {
      combo: 'mod+s',
      run: (e) => {
        const view = ctx.need('sessions').active.value;
        if (!e.shiftKey || !isLive(view)) return false;
        e.preventDefault();
        openPanel('browser');
        void call('browser.pick', { sessionId: view.id, on: !states(view).value.picking }).then((r) => { if (r.ok) states(view).value = r.value; else toast(r.error); });
        return true;
      },
    });
  },
};

export const tasksFeature: FeatureDef = {
  id: 'tasks',
  name: T('Список задач', 'Task list'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Список задач агента над полем ввода: агент заводит его для работы из нескольких шагов и отмечает шаги по ходу, субагенты работают с тем же списком. Хранится в папке данных, по файлу на сессию.',
    'The agent\'s task list above the input: the agent creates it for work of several steps and checks steps off as it goes; subagents work on the same list. Kept in the data folder, one file per session.'),
  apply(ctx) {
    const lists = viewState(() => signal<Task[]>([]));
    /** `fetched`: the file was asked for; `evented`: an event set the list, so a later file read is older. */
    const state = viewState(() => ({ fetched: false, evented: false }));
    ctx.provide('tasks', { of: lists });
    ctx.on('pi/event', ({ view, event }) => {
      if (event.type !== 'tasks') return;
      state(view).evented = true;
      lists(view).value = event.tasks;
    });
    // Once per view, from the file (a session that is not running, a reloaded window); events keep it current after that.
    ctx.on('session/activated', ({ view }) => {
      if (!view.id || state(view).fetched) return;
      state(view).fetched = true;
      void call('tasks.list', { sessionId: view.id }).then((r) => { if (r.ok && !state(view).evented) lists(view).value = r.value; });
    });
    ctx.register('ui.composer', 'tasks', { place: 'above', component: TaskListSlot });
    for (const tool of TASK_TOOLS) ctx.register('ui.items', `tool:${tool}`, TaskCallView);
  },
};

export const worktrees: FeatureDef = {
  id: 'worktrees',
  name: T('Worktree', 'Worktree'),
  group: G.agent,
  deps: ['agent-loop', 'ui-shell'],
  desc: T('Флажок Worktree под полем ввода новой сессии в git-репозитории: сессия работает в своей копии репозитория (папка worktrees/ в данных приложения) на новой ветке nullcode/…. Если в папке проекта открыта не основная ветка, сессия получает worktree и без флажка.',
    'A Worktree checkbox under the input of a new session in a git repository: the session works in its own copy of the repository (the worktrees/ folder in the app data) on a new branch nullcode/…. When the project folder is not on its default branch, the session gets a worktree without the checkbox too.'),
  apply(ctx) {
    ctx.effect(() => persist(worktreePref, WORKTREE_PREF_KEY));
    ctx.register('ui.composer', 'worktree', { place: 'below', order: 7, component: WorktreeToggle });
    // Only the request: the main process decides whether the session can and should move.
    ctx.hook('prompt/send', (value, next) => next(worktreePref.value ? { ...value, worktree: true } : value));
  },
};

export const sessionSearch: FeatureDef = {
  id: 'session-search',
  name: T('Поиск по сессиям', 'Session search'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Кнопка «Поиск» и ⌘K открывают окно поиска по названиям и тексту сессий.', 'The Search button and ⌘K open a dialog that searches session titles and text.'),
  apply(ctx) {
    ctx.register('ui.sidebar', 'search', { place: 'top', order: 20, label: T('Поиск', 'Search'), icon: IC.search, hint: `${MOD}K`, run: () => { searchOpen.value = true; } });
    ctx.register('ui.overlays', 'search', { order: 20, component: SearchModal });
    ctx.register('ui.keys', 'search', {
      combo: 'mod+k',
      run: (e) => {
        e.preventDefault();
        searchOpen.value = !searchOpen.value;
        return true;
      },
    });
    ctx.effect(() => () => { searchOpen.value = false; });
  },
};

const hasEntry = (_s: SessionView, it: Item) => (it.kind === 'user' || it.kind === 'text') && it.entryId !== null;

export const sessionForks: FeatureDef = {
  id: 'session-forks',
  name: T('Ветки сессий', 'Session branches'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('«Ветка отсюда» под сообщениями: новая сессия с историей до этого места (fork в pi). Ветки видны под родителем в боковой панели, путь — в заголовке.',
    '"Branch from here" under messages: a new session with history up to that point (pi fork). Branches appear under their parent in the sidebar, with the path in the title.'),
  apply(ctx) {
    async function fork(s: SessionView, it: Item) {
      if (!isLive(s) || (it.kind !== 'user' && it.kind !== 'text') || !it.entryId) return;
      const r = await call('sessions.fork', { sessionId: s.id, entryId: it.entryId });
      if (!r.ok) {
        toast(r.error);
        return;
      }
      const sessions = ctx.need('sessions');
      const v = sessions.adopt(r.value, { project: s.project.value, prev: s.t.value, prefill: r.value.prefill });
      await sessions.refresh();
      sessions.select(v.id);
    }
    ctx.register('ui.messageActions', 'fork', { order: 10, label: T('Ветка отсюда', 'Branch from here'), icon: IC.branch, kinds: ['user', 'text'], enabled: hasEntry, run: (s: SessionView, it: Item) => void fork(s, it) });
  },
};

function CopyAction({ it }: ItemProps): VNode {
  const text = it.kind === 'user' || it.kind === 'text' ? it.text : '';
  return html`<${CopyButton} text=${text} title=${L('Копировать сообщение', 'Copy message')} />`;
}

export const messageCopy: FeatureDef = {
  id: 'message-copy',
  name: T('Копирование сообщений', 'Copy messages'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Кнопка «Копировать» под вашими сообщениями и ответами агента; копирует текст в исходной разметке Markdown.', 'A Copy button under your messages and agent replies; copies the text as source Markdown.'),
  apply(ctx) {
    ctx.register('ui.messageActions', 'copy', { order: 5, kinds: ['user', 'text'], component: CopyAction });
  },
};

export const attachments: FeatureDef = {
  id: 'attachments',
  name: T('Файлы в контексте', 'Context files'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('«+» открывает системный выбор файлов; «@» — список файлов и папок проекта (папки раскрываются) и других чатов. Содержимое уходит вместе с сообщением.',
    '"+" opens the system file picker; "@" lists project files and folders (folders drill in) and other chats. The content goes with the message.'),
  apply(ctx) {
    /** Paths inserted through the "@" list (sent as file attachments when mentioned). */
    const picked = viewState(() => new Set<string>());
    ctx.provide('attachments', {
      mentions: (v, text) => mentionedPaths(text, picked(v)),
      clear: (v) => picked(v).clear(),
    });
    const completer: Completer = {
      prefix: '@',
      order: 20,
      async items(q, s) {
        const out: Completion[] = [];
        const { dir, rest } = splitQuery(q);
        const project = s.project.value;
        if (project) {
          // A worktree session's files are those of its worktree, which may be on another branch.
          const own = ctx.need('sessions').summary(s.id);
          const folder = own?.worktree ? own.cwd : project;
          const r = await call('files.list', { projectPath: folder, query: dir + rest, limit: 30 });
          if (r.ok) {
            for (const e of visibleEntries(r.value.entries, q, 30)) {
              out.push({ key: e.path, section: L('Файлы и папки', 'Files and folders'), icon: e.dir ? IC.folder : IC.file, label: baseName(e.path), hint: parentOf(e.path) || './', insert: '@' + e.path + (e.dir ? '' : ' '), keepOpen: e.dir, after: () => picked(s).add(e.path) });
            }
          } else out.push({ key: 'files-error', section: L('Файлы и папки', 'Files and folders'), icon: IC.warn, label: tx(errorText(r.error).title), hint: r.error.code, disabled: true });
        }
        if (!dir) {
          const sv = ctx.need('sessions');
          const now = Date.now();
          const chats = sv.list.value
            .filter((x) => x.id !== s.id && x.persisted && (project ? x.kind === 'project' && x.project === project : x.kind === 'chat') && sv.title(x.id).toLowerCase().includes(rest.toLowerCase()))
            .slice(0, 6);
          for (const c of chats) {
            const title = sv.title(c.id);
            out.push({ key: 'chat:' + c.id, section: project ? L('Чаты проекта', 'Project chats') : L('Чаты', 'Chats'), icon: IC.chat, label: title, hint: fmtWhen(c.modifiedAt, now, locale.value), pick: (api) => api.attach({ id: attachmentId(), kind: 'chat', sessionId: c.id, name: title }) });
          }
        }
        return out;
      },
    };
    ctx.register('ui.composer', 'attach', { place: 'inside', order: 10, component: AttachButton });
    ctx.register('ui.completers', '@', completer);
  },
};

export const projectTrust: FeatureDef = {
  id: 'project-trust',
  name: T('Доверие проектам', 'Project trust'),
  group: G.agent,
  deps: ['ui-shell'],
  desc: T('Один раз спрашивает, доверять ли каталогу .pi/ проекта (команды, навыки, расширения, настройки). Без доверия pi их не загружает.', 'Asks once whether to trust a project\'s .pi/ directory (commands, skills, extensions, settings). Without trust pi does not load them.'),
  apply(ctx) {
    const asked = new Set<string>();
    const check = ({ view }: { view: SessionView }) => {
      const path = view.project.value;
      if (!path || asked.has(path)) return;
      const p = ctx.need('sessions').project(path);
      if (!p || p.trust !== 'unset') return;
      asked.add(path);
      trustAsk.value = p;
    };
    ctx.on('session/activated', check);
    ctx.on('session/started', check);
    ctx.register('ui.overlays', 'trust', { order: 30, component: TrustModal });
    ctx.effect(() => () => { trustAsk.value = null; });
  },
};

export const extensionDialogs: FeatureDef = {
  id: 'extension-dialogs',
  name: T('Диалоги расширений', 'Extension dialogs'),
  group: G.agent,
  deps: ['agent-loop'],
  desc: T('Запросы расширений pi (выбор, подтверждение, ввод текста) прямо в чате; ответ уходит в pi.', 'pi extension requests (select, confirm, text input) right in the chat; the answer goes back to pi.'),
  apply(ctx) {
    ctx.register('ui.items', 'ext-ui', ExtUiItemView);
  },
};

const USAGE_KEY = 'nc.modelUsage.v1';

export const modelFavorites: FeatureDef = {
  id: 'model-favorites',
  name: T('Избранные модели', 'Favorite models'),
  group: G.ui,
  deps: ['agent-loop'],
  desc: T('Группа «Избранное» в выборе модели: самые используемые модели за последние 30 дней, по числу отправленных сообщений. Счётчики хранятся только в этом приложении.',
    'A Favorites group in the model picker: the models used most over the last 30 days, by messages sent. The counts stay in this app.'),
  apply(ctx) {
    const agent = ctx.need('agent');
    const usage = signal<ModelUsage>(loadUsage(store.get<unknown>(USAGE_KEY, {}), Date.now()));
    ctx.provide('favorites', {
      version: usage,
      group(lookup, filter) {
        const models = favoriteModels(usage.value, lookup, Date.now(), filter);
        return models.length > 0 ? { key: 'favorites', name: L('Избранное', 'Favorites'), models } : null;
      },
    });
    // Counts a message only once pi took it, under the model the session runs.
    ctx.hook('prompt/send', async (value, next) => {
      const sent = await next(value);
      const ref = agent.effectiveModel(value.view);
      if (sent && ref) {
        usage.value = recordUse(usage.value, ref, Date.now());
        store.set(USAGE_KEY, usage.value);
      }
      return sent;
    });
  },
};

const UNREAD_KEY = 'nc.unread';

export const unreadSessions: FeatureDef = {
  id: 'unread-sessions',
  name: T('Непрочитанные ответы', 'Unread replies'),
  group: G.ui,
  deps: ['ui-shell'],
  desc: T('Точка у сессии в боковой панели, когда модель закончила ответ, пока сессия не была открыта или окно было не в фокусе. Пропадает, когда сессию открывают.',
    'A dot on a session in the sidebar when the model finished a reply while the session was not open or the window had no focus. It goes away when the session is shown.'),
  apply(ctx) {
    const sessions = ctx.need('sessions');
    const unread = signal<ReadonlySet<string>>(new Set(store.get<string[]>(UNREAD_KEY, [])));
    ctx.effect(() => persist(unread, UNREAD_KEY, (set) => [...set]));
    ctx.provide('unread', { has: (id) => unread.value.has(id) });
    const settled = (id: string) => {
      // `turn/settled` comes after an async rebuild, by which time the session may be deleted.
      if (!sessions.byId.value.has(id)) return;
      if (id !== sessions.activeId.value || !document.hasFocus()) unread.value = markUnread(unread.value, id);
    };
    ctx.on('turn/settled', ({ view }) => settled(view.id));
    ctx.on('session/crashed', ({ view }) => settled(view.id));
    ctx.on('session/activated', ({ view }) => { unread.value = markRead(unread.value, view.id); });
    ctx.effect(() => {
      const onFocus = () => { unread.value = markRead(unread.value, sessions.activeId.value); };
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    });
    ctx.effect(() => effect(() => {
      const known = sessions.byId.value;
      if (sessions.listed.value) unread.value = pruneUnread(unread.peek(), known);
    }));
  },
};
