/**
 * Shell state shared by the shell features and components: right panel, sidebar, widths,
 * collapsed branches and groups (each persisted to localStorage by one effect), dialogs and toasts.
 * Components and features read and write these signals directly.
 */
import { effect, signal, type Signal } from '@preact/signals';
import type { AppError } from '../../shared/errors.ts';
import { store } from '../store.ts';
import type { WidthLimits } from './widgets.ts';

export const SIDE_W: WidthLimits = { def: 264, min: 200, max: 420 };
export const PANEL_W: WidthLimits = { def: 440, min: 320, max: 1100 };

/**
 * Writes every later change of `sig` to `key` (the initial value is not written back).
 * @returns Stops writing.
 */
export function persist<T>(sig: Signal<T>, key: string, toJson: (value: T) => unknown = (v) => v): () => void {
  let first = true;
  return effect(() => {
    const value = toJson(sig.value);
    if (first) first = false;
    else store.set(key, value);
  });
}

/** Right panel id, whether it is open (restored only on wide windows, where it does not cover the chat), and full-screen mode. */
export const panel = signal<string>(store.get('nc.panel', 'diff'));
export const panelOpen = signal<boolean>(store.get('nc.panelOpen', false) && (typeof window === 'undefined' || window.innerWidth > 1100));
export const panelMax = signal(false);
/** Narrow windows: the sidebar slides over the transcript. */
export const sidebarOpen = signal(false);
export const sideW = signal<number>(store.get('nc.sideW', SIDE_W.def));
export const panelW = signal<number>(store.get('nc.panelW', PANEL_W.def));
/** Open settings section ('' = first), or null when closed. */
export const settingsOpen = signal<string | null>(null);
export const searchOpen = signal(false);
/** Session ids whose branches the user collapsed. */
export const collapsed = signal<Set<string>>(new Set(store.get<string[]>('nc.collapsed', [])));
/** Sidebar group keys (project folder or `chat`) whose sessions the user hid. */
export const collapsedGroups = signal<Set<string>>(new Set(store.get<string[]>('nc.collapsedGroups', [])));
/** Short messages at the bottom of the window. */
export const toasts = signal<Array<{ id: number; text: string | AppError }>>([]);

persist(panel, 'nc.panel');
persist(panelOpen, 'nc.panelOpen');
persist(sideW, 'nc.sideW');
persist(panelW, 'nc.panelW');
persist(collapsed, 'nc.collapsed', (set) => [...set]);
persist(collapsedGroups, 'nc.collapsedGroups', (set) => [...set]);

/**
 * Opens a right panel.
 * @param id Panel id (`ui.panels` key).
 */
export function openPanel(id: string): void {
  panel.value = id;
  panelOpen.value = true;
  sidebarOpen.value = false;
}

/** Closes the right panel (and leaves full-screen mode). */
export function closePanel(): void {
  panelOpen.value = false;
  panelMax.value = false;
}

/**
 * Opens a panel, or closes it when it is the open one.
 * @param id Panel id.
 */
export function togglePanel(id: string): void {
  if (panelOpen.value && panel.value === id) closePanel();
  else openPanel(id);
}

let toastSeq = 0;
/**
 * Shows a toast for 6 seconds.
 * @param text Message or typed failure.
 */
export function toast(text: string | AppError): void {
  const id = ++toastSeq;
  toasts.value = [...toasts.value.slice(-3), { id, text }];
  setTimeout(() => { toasts.value = toasts.value.filter((t) => t.id !== id); }, 6000);
}

/** Platform shortcut label of ⌘K / Ctrl K. */
export const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl ';
