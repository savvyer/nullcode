import { effect } from '@preact/signals';
import { L, locale, T, tx } from '../i18n.ts';
import { call } from '../bridge.ts';
import type { Context } from '../kernel.ts';
import { sorted } from '../ctx.ts';
import { matchesCombo } from '../logic/keys.ts';
import { isLive, type Completer, type SessionView } from '../types.ts';
import { ProjectPicker } from '../ui/composer.ts';
import { ErrorItemView, InstallGitBashAction, NoticeItemView, RestartAction, RetryModelsAction, TextItemView, ThinkingItemView, UserItemView } from '../ui/items.ts';
import { IC, Menu, openDialogs, Tooltips } from '../ui/kit/index.ts';
import { ConfirmModal, goInSettings, SettingsModal, Toasts } from '../ui/modals.ts';
import { GeneralSettings } from '../ui/settings.ts';
import { panelMax, searchOpen, settingsFocus, settingsOpen, toast } from '../ui/state.ts';

/** The dialogs whose shortcut also closes them. */
const TOGGLED: Record<string, () => boolean> = { settings: () => settingsOpen.value !== null, search: () => searchOpen.value };

/** Under an open dialog a shortcut would act out of sight. */
const reachable = (key: string): boolean => openDialogs() === 0 || (openDialogs() === 1 && !!TOGGLED[key]?.());

export function uiShell(ctx: Context): void {
  const keys = ctx.registry('ui.keys');
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    for (const [id, k] of sorted(keys)) if (matchesCombo(k.combo, e) && reachable(id) && k.run(e)) return;
  });
  ctx.register('ui.keys', 'panel-restore', {
    combo: 'escape',
    order: 10,
    run: () => {
      if (!panelMax.value) return false;
      panelMax.value = false;
      return true;
    },
  });
  ctx.register('ui.items', 'user', UserItemView);
  // An extension message without its own `custom:<type>` view stays hidden, as in pi's TUI.
  ctx.register('ui.items', 'custom', () => null);
  ctx.register('ui.items', 'text', TextItemView);
  ctx.register('ui.items', 'thinking', ThinkingItemView);
  ctx.register('ui.items', 'notice', NoticeItemView);
  ctx.register('ui.items', 'error', ErrorItemView);
  ctx.register('ui.errorActions', 'restart', { component: RestartAction });
  ctx.register('ui.errorActions', 'install-git-bash', { component: InstallGitBashAction });
  ctx.register('ui.errorActions', 'retry-models', { component: RetryModelsAction });
  ctx.register('ui.composer', 'project', { place: 'below', order: 5, component: ProjectPicker });
  ctx.register('ui.overlays', 'confirm', { order: 40, component: ConfirmModal });
  ctx.register('ui.overlays', 'menu', { order: 50, component: Menu });
  ctx.register('ui.overlays', 'tooltips', { order: 98, component: Tooltips });
  ctx.register('ui.overlays', 'toasts', { order: 99, component: Toasts });
}

export function settings(ctx: Context): void {
  ctx.provide('settings', {
    open: (section = '', focus = null) => {
      settingsFocus.value = focus;
      settingsOpen.value = section;
    },
    close: () => { settingsOpen.value = null; },
  });
  // However Settings closes, what it was opened for does not outlive it.
  effect(() => { if (settingsOpen.value === null) settingsFocus.value = null; });
  ctx.register('ui.overlays', 'settings', { order: 10, component: SettingsModal });
  ctx.register('ui.sidebar', 'settings', { label: T('Настройки', 'Settings'), icon: IC.gear, place: 'head', order: 30, run: () => { settingsOpen.value = ''; } });
  ctx.register('ui.keys', 'settings', {
    combo: 'mod+,',
    run: (e) => {
      e.preventDefault();
      goInSettings(settingsOpen.value === null ? '' : null);
      return true;
    },
  });
}

export function i18n(ctx: Context): void {
  effect(() => { document.documentElement.lang = locale.value; });
  ctx.register('ui.settings', 'general', { order: 10, label: T('Общие', 'General'), component: GeneralSettings });
}

const REREAD_MS = 5_000;

export function commands(ctx: Context): void {
  const commands = ctx.registry('commands');
  const sessions = ctx.need('sessions');
  const SOURCE_ORDER: Record<string, number> = { prompt: 0, skill: 1, extension: 2 };
  /** Commands of the folder the draft is in, read again when the list opens: files change outside the app. */
  let read: { project: string | null; trust: string | undefined; /** When the answer came; null until then. */ at: number | null } | null = null;
  const readDraft = async (s: SessionView) => {
    const project = s.project.value;
    // pi loads the project's own commands only once it is trusted.
    const trust = sessions.project(project)?.trust;
    if (read?.project !== project) s.commands.value = [];
    else if (read.trust === trust && (read.at === null || Date.now() - read.at < REREAD_MS)) return;
    const mine: NonNullable<typeof read> = (read = { project, trust, at: null });
    const r = await call('projects.commands', { path: project });
    mine.at = Date.now();
    if (r.ok && read === mine) s.commands.value = r.value;
  };
  const completer: Completer = {
    prefix: '/',
    order: 10,
    items(q, s, atStart) {
      if (s.id === null) void readDraft(s);
      // The app and pi's extensions run only a command that is the whole message.
      const ours = !atStart ? [] : commands.list().filter(([k, v]) => k.startsWith('/' + q) && (isLive(s) || !v.needsSession)).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => ({ key: k, section: L('Приложение', 'App'), label: k, hint: tx(v.desc), insert: k + ' ' }));
      const pi = s.commands.value.filter((c) => (atStart || c.source !== 'extension') && c.name.toLowerCase().includes(q.toLowerCase()) && !commands.get('/' + c.name))
        .sort((a, b) => (SOURCE_ORDER[a.source] ?? 3) - (SOURCE_ORDER[b.source] ?? 3) || a.name.localeCompare(b.name))
        .map((c) => ({
          key: 'pi:' + c.name,
          section: c.source === 'prompt' ? L('Команды', 'Commands') : c.source === 'skill' ? L('Навыки', 'Skills') : L('Расширения', 'Extensions'),
          label: '/' + c.name,
          hint: c.description ?? '',
          insert: '/' + c.name + ' ',
        }));
      return [...ours, ...pi].slice(0, 60);
    },
  };
  ctx.register('ui.completers', '/', completer);
  ctx.register('commands', '/new', { desc: T('Новая сессия в другой папке', 'New session in another folder'), run: () => sessions.newSession() });
  ctx.register('commands', '/nofolder', { desc: T('Новая сессия без папки', 'New session without a folder'), run: async () => { await sessions.startIn(null); } });
  ctx.register('commands', '/name', {
    desc: T('Переименовать сессию: /name <название>', 'Rename the session: /name <title>'),
    needsSession: true,
    async run(s, args) {
      if (!s.id || !args) {
        toast(L('Укажите название: /name <название>', 'Give a title: /name <title>'));
        return;
      }
      await sessions.rename(s.id, args);
    },
  });
}

