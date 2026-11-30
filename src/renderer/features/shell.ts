/**
 * Core shell features: `ui-shell` (UI registries, keyboard shortcuts, toasts, the base transcript
 * items and error actions), `settings` (dialog, ⌘,), `i18n` (General section, `lang` attribute),
 * `theme` (`data-theme` attribute from the app settings),
 * `commands` (registry and the "/" completer), `feature-manager` (Features section).
 */
import { effect } from '@preact/signals';
import { L, locale, T, tx } from '../i18n.ts';
import { createRegistry, type FeatureDef } from '../kernel.ts';
import { sorted, svc } from '../ctx.ts';
import type { CommandDef, Completer, KeyBinding } from '../types.ts';
import { ProjectPicker } from '../ui/composer.ts';
import { IC } from '../ui/icons.ts';
import { ErrorItemView, InstallGitBashAction, NoticeItemView, RestartAction, RetryModelsAction, TextItemView, ThinkingItemView, UserItemView } from '../ui/items.ts';
import { Menu } from '../ui/menu.ts';
import { ConfirmModal, SettingsModal, Toasts } from '../ui/modals.ts';
import { GeneralSettings, FeaturesPanel } from '../ui/settings.ts';
import { panelMax, settingsOpen, toast } from '../ui/state.ts';
import { G } from './groups.ts';

/** Whether a key event matches a `KeyBinding.combo`. */
function matches(combo: string, e: KeyboardEvent): boolean {
  const mod = combo.startsWith('mod+');
  return (!mod || e.metaKey || e.ctrlKey) && e.key.toLowerCase() === (mod ? combo.slice(4) : combo);
}

export const uiShell: FeatureDef = {
  id: 'ui-shell',
  name: T('Оболочка интерфейса', 'UI shell'),
  group: G.core,
  required: true,
  deps: ['session-log'],
  desc: T('Реестры UI: элементы транскрипта, панели, кнопки поля ввода, подсказки, ссылки, окна. Базовые элементы: сообщения, размышления, ошибки.',
    'UI registries: transcript items, panels, composer controls, completers, links, overlays. Base items: messages, thinking, errors.'),
  apply(ctx) {
    ctx.provide('ui.items', createRegistry());
    ctx.provide('ui.panels', createRegistry());
    ctx.provide('ui.composer', createRegistry());
    ctx.provide('ui.sidebar', createRegistry());
    ctx.provide('ui.completers', createRegistry());
    ctx.provide('ui.overlays', createRegistry());
    ctx.provide('ui.messageActions', createRegistry());
    ctx.provide('ui.empty', createRegistry());
    ctx.provide('ui.errorActions', createRegistry());
    const keys = createRegistry<KeyBinding>();
    ctx.provide('ui.keys', keys);
    ctx.effect(() => {
      const onKey = (e: KeyboardEvent) => {
        if (e.defaultPrevented) return;
        for (const [, k] of sorted(keys)) if (matches(k.combo, e) && k.run(e)) return;
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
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
    ctx.register('ui.overlays', 'toasts', { order: 99, component: Toasts });
  },
};

export const settingsFeature: FeatureDef = {
  id: 'settings',
  name: T('Настройки', 'Settings'),
  group: G.core,
  required: true,
  deps: ['ui-shell'],
  desc: T('Окно настроек с разделами. Функции добавляют разделы через реестр ui.settings. ⌘, открывает окно.', 'Settings dialog with sections. Features add sections through the ui.settings registry. ⌘, opens it.'),
  apply(ctx) {
    ctx.provide('ui.settings', createRegistry());
    ctx.provide('settings', { open: (section = '') => { settingsOpen.value = section; }, close: () => { settingsOpen.value = null; } });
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
    ctx.effect(() => () => { settingsOpen.value = null; });
  },
};

export const i18nFeature: FeatureDef = {
  id: 'i18n',
  name: T('Язык интерфейса', 'Interface language'),
  group: G.core,
  required: true,
  deps: ['settings'],
  desc: T('Русский и английский. Раздел «Общие»; переключение сразу меняет интерфейс и сохраняется в настройках приложения.', 'Russian and English. The General section; switching updates the UI at once and is saved in the app settings.'),
  apply(ctx) {
    ctx.effect(() => effect(() => { document.documentElement.lang = locale.value; }));
    ctx.register('ui.settings', 'general', { order: 10, label: T('Общие', 'General'), component: GeneralSettings });
  },
};

export const themeFeature: FeatureDef = {
  id: 'theme',
  name: T('Тема', 'Theme'),
  group: G.core,
  required: true,
  deps: ['i18n'],
  desc: T('Системная, светлая или тёмная. Раздел «Общие»; переключение сразу меняет цвета и сохраняется в настройках приложения.', 'System, light or dark. The General section; switching updates the colors at once and is saved in the app settings.'),
  apply(ctx) {
    // Without the attribute styles.css follows prefers-color-scheme (system, or nativeTheme.themeSource in Electron).
    const root = document.documentElement;
    ctx.effect(() => {
      const stop = effect(() => {
        const theme = svc('app')?.settings.value?.theme ?? 'system';
        if (theme === 'system') delete root.dataset['theme'];
        else root.dataset['theme'] = theme;
      });
      return () => { stop(); delete root.dataset['theme']; };
    });
  },
};

export const commandsFeature: FeatureDef = {
  id: 'commands',
  name: T('Slash-команды', 'Slash commands'),
  group: G.core,
  required: true,
  deps: ['ui-shell'],
  desc: T('Реестр команд приложения и подсказка по «/»: команды приложения, команды pi (шаблоны), навыки и команды расширений. Команды приложения выполняются без хода модели.',
    'The app command registry and the "/" completer: app commands, pi commands (templates), skills and extension commands. App commands run without a model turn.'),
  apply(ctx) {
    const commands = createRegistry<CommandDef>();
    ctx.provide('commands', commands);
    const sessions = () => ctx.need('sessions');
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
    ctx.register('commands', '/new', { desc: T('Новая сессия в другой папке', 'New session in another folder'), run: () => sessions().newSession() });
    ctx.register('commands', '/chat', { desc: T('Новый «Просто чат» без файлов и команд', 'New "Just chat" without files or commands'), run: async () => { await sessions().startIn(null); } });
    ctx.register('commands', '/name', {
      desc: T('Переименовать сессию: /name <название>', 'Rename the session: /name <title>'),
      async run(s, args) {
        if (!s.id || !args) {
          toast(L('Укажите название: /name <название>', 'Give a title: /name <title>'));
          return;
        }
        await sessions().rename(s.id, args);
      },
    });
  },
};

export const featureManager: FeatureDef = {
  id: 'feature-manager',
  name: T('Менеджер функций', 'Feature manager'),
  group: G.core,
  required: true,
  deps: ['settings'],
  desc: T('Раздел настроек «Функции»: включение, зависимости и регистрации каждой функции.', 'The Features settings section: toggles, dependencies, and registrations of each feature.'),
  apply(ctx) {
    ctx.register('ui.settings', 'features', { order: 90, label: T('Функции', 'Features'), component: FeaturesPanel });
  },
};
