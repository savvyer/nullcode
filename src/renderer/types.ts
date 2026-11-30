/**
 * Types shared by the features and components: the per-session view model, the services features
 * provide, the values of the UI registries, and the kernel's service, event and hook names
 * (declaration-merged into `ServiceMap`, `KernelEventMap` and `HookMap` of src/renderer/kernel.ts).
 */
import type { SubagentSnapshot } from '../shared/subagents.ts';
import type { Task } from '../shared/tasks.ts';
import type { ReadonlySignal, Signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import type { AppSettings, CatalogState, CheckpointContent, ModelInfo, OpenedSession, ProjectInfo, PromptAttachment, RevertResult, SecretsStatus, SessionRunStatus, SessionSummary, SettingsPatch, SystemInfo } from '../shared/api.ts';
import type { BrowserState, PickedElement } from '../shared/browser.ts';
import type { CheckpointInfo } from '../shared/checkpoints.ts';
import type { AppError, Result } from '../shared/errors.ts';
import type { PiEvent, PiSessionStats, PiSlashCommand, PiState, ThinkingLevel } from '../shared/pi-types.ts';
import type { Tx } from './i18n.ts';
import type { Host, Registry } from './kernel.ts';
import type { ErrorAction } from './logic/errors.ts';
import type { EntryLog, Item, Transcript } from './logic/transcript.ts';
import type { ModelGroup, PickerFilter } from './logic/models.ts';

/** An attachment waiting in the composer. */
export type ComposerAttachment =
  | { id: string; kind: 'upload'; token: string; name: string; size: number; fileKind: 'image' | 'text' }
  | { id: string; kind: 'chat'; sessionId: string; name: string }
  /** An element picked in the built-in browser, with the user's note. */
  | { id: string; kind: 'element'; token: string; name: string; comment: string };

/**
 * Renderer state of one session (or of the draft: the empty chat before a session exists).
 * Optional features keep their own per-view state with `viewState` (src/renderer/ctx.ts).
 */
export interface SessionView {
  /** Session id; null for the draft. It changes when pi re-creates an unsaved session (`session.replaced`). */
  id: string | null;
  t: Signal<Transcript>;
  /** Session entries behind `t` (plain data, not a signal): later rebuilds fetch only newer entries. */
  log: EntryLog | null;
  state: Signal<PiState | null>;
  stats: Signal<PiSessionStats | null>;
  commands: Signal<PiSlashCommand[]>;
  status: Signal<SessionRunStatus>;
  /** pi runs a turn or the transcript still folds one; notifies only when it flips. */
  busy: ReadonlySignal<boolean>;
  /** Text of the first user message, whitespace collapsed (the title until the session file is indexed). */
  firstText: ReadonlySignal<string>;
  /** `sessions.open` has returned (the transcript reflects the file). */
  loaded: Signal<boolean>;
  loadError: Signal<AppError | null>;
  /** Composer text and attachments, kept per session. */
  draft: Signal<string>;
  attachments: Signal<ComposerAttachment[]>;
  /** Project folder, or null for a folderless chat. */
  project: Signal<string | null>;
}

/** A view of a session (not the draft). */
export type LiveView = SessionView & { id: string };

/**
 * Whether a view has a session.
 * @param v A view.
 * @returns False for the draft.
 */
export const isLive = (v: SessionView): v is LiveView => v.id !== null;

/** App data loaded at startup (service `app`). */
export interface AppService {
  settings: Signal<AppSettings | null>;
  secrets: Signal<SecretsStatus | null>;
  catalog: Signal<CatalogState | null>;
  system: Signal<SystemInfo | null>;
  /** Some provider has a key, saved or in the environment. */
  hasKey: ReadonlySignal<boolean>;
  /** Ids of the providers with a key (saved or in the environment). */
  keyed: ReadonlySignal<ReadonlySet<string>>;
  load(): Promise<void>;
  setSettings(patch: SettingsPatch): Promise<void>;
  refreshSecrets(): Promise<void>;
  refreshModels(): Promise<AppError | null>;
  /** A catalog model by `provider/id`. */
  model(ref: string | undefined): ModelInfo | undefined;
  /** Whether a provider has a key (saved or in the environment). */
  keyFor(provider: string): boolean;
}

/** How `SessionsService.adopt` fills a view. */
export interface AdoptOptions {
  project: string | null;
  /** The transcript the rebuild continues from (thinking durations, compaction estimate). */
  prev?: Transcript;
  /** User message text (with attachment blocks) to put into the composer. */
  prefill?: string | null;
}

/** Sessions and the active view (service `sessions`). */
export interface SessionsService {
  list: Signal<SessionSummary[]>;
  /** True once the first `list` reply has been applied (before it, an empty list means not loaded yet). */
  listed: ReadonlySignal<boolean>;
  projects: Signal<ProjectInfo[]>;
  /** `list` by session id. */
  byId: ReadonlySignal<Map<string, SessionSummary>>;
  /** Active session id, or null for the draft. */
  activeId: Signal<string | null>;
  /** The draft (no session yet); its `project` is where the first message starts one. */
  draft: SessionView;
  active: ReadonlySignal<SessionView>;
  view(id: string): LiveView;
  summary(id: string | null): SessionSummary | undefined;
  title(id: string | null): string;
  select(id: string | null): void;
  refresh(): Promise<void>;
  /** Loads app data and the session list (startup). */
  init(): Promise<void>;
  /** Asks for a folder and starts a session there. */
  newSession(): Promise<void>;
  /** Opens the empty draft in a project folder, or as a folderless chat for null. */
  newDraft(project: string | null): void;
  /** Renames a session; failures show as a toast. */
  rename(id: string, name: string): Promise<void>;
  /** Deletes sessions and their files for good (the caller asks first); failures show as a toast. */
  remove(ids: readonly string[]): Promise<void>;
  /** Starts a session in a project, or a folderless chat for null; it becomes active. */
  startIn(project: string | null): Promise<LiveView | null>;
  /** Fills the view of an opened session (open, start, fork): entries, state, status, commands and stats. */
  adopt(opened: OpenedSession, options: AdoptOptions): LiveView;
  /** Re-opens a session (restart after a crash, load errors). */
  reopen(view: LiveView): Promise<void>;
  /** Reloads the transcript from the session's entries (only the entries appended since the last load). */
  rebuild(view: LiveView): Promise<void>;
  refreshStats(view: LiveView): Promise<void>;
  /** Reports a failure in the view's transcript. */
  fail(view: SessionView, error: AppError): void;
  project(path: string | null): ProjectInfo | undefined;
}

/** Value of the `prompt/send` hook. */
export interface PromptSend {
  view: LiveView;
  text: string;
  attachments: PromptAttachment[];
  /** The first prompt starts the session in its own git worktree (feature `worktrees`). */
  worktree?: boolean;
}

/** Extra groups on top of the model picker (service `favorites`, feature `model-favorites`). */
export interface FavoritesService {
  /** Changes whenever the group may change (a picker recomputes on it). */
  version: ReadonlySignal<unknown>;
  /** The Favorites group for the picker's filter, or null when nothing was used lately. */
  group(lookup: (ref: string) => ModelInfo | undefined, filter: PickerFilter): ModelGroup | null;
}

/** Turns (service `agent`). */
export interface AgentService {
  send(view: SessionView, text: string, attachments: ComposerAttachment[], mentions: string[]): Promise<boolean>;
  abort(view: LiveView): Promise<void>;
  setModel(view: SessionView, ref: string): Promise<void>;
  setEffort(view: SessionView, level: ThinkingLevel): Promise<void>;
  respondUi(view: LiveView, requestId: string, answer: { value?: string; confirmed?: boolean; cancelled?: boolean }): Promise<void>;
  /** The session's model, else the default model ('' when neither is known). */
  effectiveModel(view: SessionView): string;
}

/** Checkpoint access (service `checkpoints`). */
export interface CheckpointsService {
  /** Checkpoints of a view; null until loaded. */
  list(view: SessionView): Signal<CheckpointInfo[] | null>;
  refresh(view: LiveView): Promise<void>;
  revert(view: LiveView, path: string, force: boolean): Promise<Result<RevertResult>>;
  content(view: LiveView, checkpointId: string): Promise<Result<CheckpointContent>>;
}

/** Subagents of the sessions (service `subagents`; src/shared/subagents.ts). */
export interface SubagentsService {
  /** Snapshots by subagent id, all depths, as the extension last reported them. */
  of(view: SessionView): Signal<Map<string, SubagentSnapshot>>;
  stop(view: LiveView, id: string): Promise<void>;
  /** Writes to a subagent from its panel (continuing it from its file if needed); false when it failed (shown as a toast). */
  send(view: LiveView, id: string, message: string): Promise<boolean>;
}

/** The session's task list (feature `tasks`, src/shared/tasks.ts). */
export interface TasksService {
  /** As the session's file or the extension's last event has it. */
  of(view: SessionView): Signal<Task[]>;
}

/** The session's built-in browser (feature `browser`, src/shared/browser.ts). */
export interface BrowserViewService {
  of(view: SessionView): Signal<BrowserState>;
  /** Elements the user picked that wait for a note before going into the composer. */
  picked(view: SessionView): Signal<PickedElement[]>;
}

/** Files picked from the "@" list (service `attachments`). */
export interface AttachmentsService {
  /** Picked paths mentioned in a prompt, sent as file attachments. */
  mentions(view: SessionView, text: string): string[];
  /** Forgets the picked paths after a sent prompt. */
  clear(view: SessionView): void;
}

/** The settings dialog (service `settings`). */
export interface SettingsDialogService {
  open(section?: string): void;
  close(): void;
}

/** Props of transcript item components. */
export interface ItemProps { it: Item; s: SessionView }
/** Props of components that render for a session. */
export interface ViewProps { s: SessionView }

/** A right-panel view (`ui.panels`); every panel with `tab !== false` gets a top bar tab. */
export interface PanelDef { label: Tx; icon: string; order?: number; tab?: boolean; component: ComponentType<ViewProps>; /** A dot on the tab (something new while another panel is shown). */ dot?: () => boolean }
/** A sidebar link (`ui.sidebar`): `top` next to "New session", otherwise in the footer. */
export interface SidebarLink { label: Tx; icon: string; order?: number; place?: 'top' | 'foot'; hint?: string; run(): void }
/** A composer control (`ui.composer`). `above`: over the input box (status of the session); `inside`: beside the input; `below`: the pickers row. */
export interface ComposerSlot { place: 'above' | 'inside' | 'below'; order?: number; component: ComponentType<ComposerSlotProps> }
export interface ComposerSlotProps { s: SessionView; api: ComposerApi }
/** What composer controls and completions can do. */
export interface ComposerApi {
  insert(text: string): void;
  attach(a: ComposerAttachment): void;
  focus(): void;
}
/** One entry of a completion list. */
export interface Completion {
  key: string;
  section?: string;
  icon?: string;
  label: string;
  hint?: string;
  /** Replaces the token. */
  insert?: string;
  /** Keep the list open after inserting (folders drill in). */
  keepOpen?: boolean;
  /** Runs instead of inserting (the token is removed). */
  pick?: (api: ComposerApi) => void;
  disabled?: boolean;
  /** Called after `insert`. */
  after?: () => void;
}
/** A completer (`ui.completers`) for tokens starting with `prefix`. */
export interface Completer { prefix: string; atStart?: boolean; order?: number; items(query: string, s: SessionView): Completion[] | Promise<Completion[]> }
/** An action under user and assistant messages (`ui.messageActions`); shown while the agent is idle. */
export interface MessageAction {
  order?: number;
  kinds: Array<Item['kind']>;
  label?: Tx;
  icon?: string;
  run?: (s: SessionView, it: Item) => void;
  enabled?: (s: SessionView, it: Item) => boolean;
  component?: ComponentType<ItemProps>;
}
/** A settings section (`ui.settings`). */
export interface SettingsSection { order?: number; label: Tx; component: ComponentType<Record<string, never>> }
/** A card in the empty chat (`ui.empty`), e.g. the first-run key prompt. */
export interface EmptyCard { order?: number; component: ComponentType<ViewProps> }
/** A dialog or other layer over the shell (`ui.overlays`). */
export interface OverlayDef { order?: number; component: ComponentType<Record<string, never>> }
/** Props of an error action button. */
export interface ErrorActionProps { error: AppError; s?: SessionView | undefined }
/** The button an error card shows for its `ErrorAction` (`ui.errorActions`, keyed by the action). */
export interface ErrorActionDef { component: ComponentType<ErrorActionProps> }
/**
 * A window keyboard shortcut (`ui.keys`), dispatched by the shell from one listener in `order`.
 * `combo` is a lowercase `KeyboardEvent.key`, optionally prefixed with `mod+` (⌘ or Ctrl).
 */
export interface KeyBinding { combo: string; order?: number; run(e: KeyboardEvent): boolean }
/** A slash command run by the app (`commands`); others go to pi. */
export interface CommandDef { desc: Tx; run(s: SessionView, args: string): void | Promise<void> }

declare module './kernel.ts' {
  interface ServiceMap {
    'feature-host': Host;
    app: AppService;
    sessions: SessionsService;
    agent: AgentService;
    favorites: FavoritesService;
    settings: SettingsDialogService;
    checkpoints: CheckpointsService;
    subagents: SubagentsService;
    tasks: TasksService;
    browser: BrowserViewService;
    attachments: AttachmentsService;
    unread: UnreadService;
    commands: Registry<CommandDef>;
    /** Keyed by item kind, or `tool:<name>` / `custom:<customType>` for one tool or extension message. */
    'ui.items': Registry<ComponentType<ItemProps>>;
    'ui.panels': Registry<PanelDef>;
    'ui.composer': Registry<ComposerSlot>;
    'ui.sidebar': Registry<SidebarLink>;
    'ui.completers': Registry<Completer>;
    'ui.overlays': Registry<OverlayDef>;
    'ui.messageActions': Registry<MessageAction>;
    'ui.empty': Registry<EmptyCard>;
    'ui.settings': Registry<SettingsSection>;
    'ui.errorActions': Registry<ErrorActionDef>;
    'ui.keys': Registry<KeyBinding>;
  }
  interface KernelEventMap {
    /** A pi event of a session, after the transcript queued it. */
    'pi/event': { view: LiveView; event: PiEvent };
    /** A view became active (also the draft). */
    'session/activated': { view: SessionView };
    /** A new session started (`startIn`). */
    'session/started': { view: LiveView };
    /** A turn settled and the transcript was rebuilt from the entries. */
    'turn/settled': { view: LiveView };
    /** The session's pi process crashed; an error card was added to its transcript. */
    'session/crashed': { view: LiveView };
  }
  interface HookMap {
    /** Rewrites or short-circuits a prompt before it reaches pi; resolves to whether it was sent. */
    'prompt/send': { value: PromptSend; result: Promise<boolean> };
  }
}

/** Sessions with a reply the user has not seen (feature `unread-sessions`). */
export interface UnreadService { has(id: string): boolean }

/** Keys of `ui.errorActions`. */
export type ErrorActionKey = Exclude<ErrorAction, null>;
