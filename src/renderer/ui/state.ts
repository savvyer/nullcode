import { effect, signal, type Signal } from '@preact/signals';
import type { AppError } from '../../shared/errors.ts';
import { store } from '../store.ts';
import { L } from '../i18n.ts';
import type { ComposerApi } from '../types.ts';
import { copyText, type WidthLimits } from './kit/index.ts';

export const SIDE_W: WidthLimits = { def: 264, min: 200, max: 420 };
export const PANEL_W: WidthLimits = { def: 440, min: 320, max: 1100 };

/** Writes every later change of `sig` to `key` (the initial value is not written back); returns the stop. */
export function persist<T>(sig: Signal<T>, key: string, toJson: (value: T) => unknown = (v) => v): () => void {
  let first = true;
  return effect(() => {
    const value = toJson(sig.value);
    if (first) first = false;
    else store.set(key, value);
  });
}

/** Whether the window is so narrow that styles.css lays the panel over the chat. */
export const coversChat = (): boolean => window.innerWidth <= 1100;

/** Right sidebar: the panel last chosen in any session (a session not looked at yet starts with it), whether the sidebar is open (restored only on wide windows, where it does not cover the chat), and full-screen mode. */
export const panel = signal<string>(store.get('nc.panel', 'diff'));
export const panelOpen = signal<boolean>(store.get('nc.panelOpen', false) && (typeof window === 'undefined' || !coversChat()));
export const panelMax = signal(false);
/** Narrow windows: the sidebar slides over the transcript. */
export const sidebarOpen = signal(false);
/** Wide windows: the user hid the sidebar. */
export const sidebarHidden = signal<boolean>(store.get('nc.sideHidden', false));
export const sideW = signal<number>(store.get('nc.sideW', SIDE_W.def));
export const panelW = signal<number>(store.get('nc.panelW', PANEL_W.def));
/** Open settings section ('' = first), or null when closed. */
/** The MCP servers the user was last told do not work, joined with `,`: every pi that starts reports them again. */
export const toldMcp = signal('');
export const settingsOpen = signal<string | null>(null);
/** What the open section shows first (Providers: a provider id); cleared when Settings closes. */
export const settingsFocus = signal<string | null>(null);
export const searchOpen = signal(false);
/** Session ids whose branches the user collapsed. */
export const collapsed = signal<Set<string>>(new Set(store.get<string[]>('nc.collapsed', [])));
/** Sidebar group keys (project folder or `nofolder`) whose sessions the user hid. */
export const collapsedGroups = signal<Set<string>>(new Set(store.get<string[]>('nc.collapsedGroups', [])));
export const toasts = signal<Array<{ id: number; text: string | AppError }>>([]);

persist(panel, 'nc.panel');
persist(panelOpen, 'nc.panelOpen');
persist(sideW, 'nc.sideW');
persist(sidebarHidden, 'nc.sideHidden');
persist(panelW, 'nc.panelW');
persist(collapsed, 'nc.collapsed', (set) => [...set]);
persist(collapsedGroups, 'nc.collapsedGroups', (set) => [...set]);

export function openPanel(): void {
  panelOpen.value = true;
  sidebarOpen.value = false;
}

export function closePanel(): void {
  panelOpen.value = false;
  panelMax.value = false;
}

let toastSeq = 0;
export function toast(text: string | AppError): void {
  const id = ++toastSeq;
  // The same words again take the place of the first ones.
  const said = JSON.stringify(text);
  toasts.value = [...toasts.value.filter((t) => JSON.stringify(t.text) !== said).slice(-3), { id, text }];
  setTimeout(() => { toasts.value = toasts.value.filter((t) => t.id !== id); }, 6000);
}

/** For menu items, which cannot show the outcome themselves. */
export async function copyOrToast(text: string): Promise<void> {
  if (!(await copyText(text))) toast(L('Не удалось скопировать', 'Copy failed'));
}

/** The mounted composer, for parts of the app outside it. */
export const composer: { api: ComposerApi | null } = { api: null };

export const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Platform shortcut label of ⌘K / Ctrl K. */
export const MOD = MAC ? '⌘' : 'Ctrl ';

/** How a shortcut of `ui.keys` is written on this platform: `mod+shift+d` is ⌘⇧D or Ctrl Shift D. */
export const comboLabel = (combo: string): string => combo.split('+').map((k) => (k === 'mod' ? MOD : k === 'shift' ? (MAC ? '⇧' : 'Shift ') : k.toUpperCase())).join('');
