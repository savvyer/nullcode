import { effect } from '@preact/signals';
import { L, locale, T, tx } from '../i18n.ts';
import type { Context } from '../kernel.ts';
import { sorted } from '../ctx.ts';
import type { Completer } from '../types.ts';
import { ProjectPicker } from '../ui/composer.ts';
import { ErrorItemView, InstallGitBashAction, NoticeItemView, RestartAction, RetryModelsAction, TextItemView, ThinkingItemView, UserItemView } from '../ui/items.ts';
import { IC, Menu, Tooltips } from '../ui/kit/index.ts';
import { ConfirmModal, SettingsModal, Toasts } from '../ui/modals.ts';
import { GeneralSettings } from '../ui/settings.ts';
import { panelMax, settingsFocus, settingsOpen, toast } from '../ui/state.ts';

function matches(combo: string, e: KeyboardEvent): boolean {
  const mod = combo.startsWith('mod+');
  return (!mod || e.metaKey || e.ctrlKey) && e.key.toLowerCase() === (mod ? combo.slice(4) : combo);
}

export function uiShell(ctx: Context): void {
  const keys = ctx.registry('ui.keys');
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    for (const [, k] of sorted(keys)) if (matches(k.combo, e) && k.run(e)) return;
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
  ctx.register('ui.sidebar', 'settings', { label: T('Настройки', 'Settings'), icon: IC.gear, order: 30, run: () => { settingsOpen.value = ''; } });
  ctx.register('ui.keys', 'settings', {
    combo: 'mod+,',
    run: (e) => {
      e.preventDefault();
      settingsOpen.value = settingsOpen.value === null ? '' : null;
      return true;
    },
  });
}

export function i18n(ctx: Context): void {
  effect(() => { document.documentElement.lang = locale.value; });
  ctx.register('ui.settings', 'general', { order: 10, label: T('Общие', 'General'), component: GeneralSettings });
}

export function commands(ctx: Context): void {
  const commands = ctx.registry('commands');
  const sessions = ctx.need('sessions');
  const SOURCE_ORDER: Record<string, number> = { prompt: 0, skill: 1, extension: 2 };
  const completer: Completer = {
    prefix: '/',
    atStart: true,
    order: 10,
    items(q, s) {
      const ours = commands.list().filter(([k]) => k.startsWith('/' + q)).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => ({ key: k, section: L('Приложение', 'App'), label: k, hint: tx(v.desc), insert: k + ' ' }));
      const pi = s.commands.value.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) && !commands.get('/' + c.name))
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
    async run(s, args) {
      if (!s.id || !args) {
        toast(L('Укажите название: /name <название>', 'Give a title: /name <title>'));
        return;
      }
      await sessions.rename(s.id, args);
    },
  });
}

