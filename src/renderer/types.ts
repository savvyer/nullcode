import type { Activity, ActivityTracker } from '../shared/activity.ts';
import type { SubagentSnapshot } from '../shared/subagents.ts';
import type { ProcessSnapshot } from '../shared/processes.ts';
import type { Task } from '../shared/tasks.ts';
import type { ReadonlySignal, Signal } from '@preact/signals';
import type { ComponentType } from 'preact';
import type { AppSettings, CatalogState, ModelChoice, ModelInfo, OpenedSession, ProjectInfo, SecretsStatus, SessionRunStatus, SessionSummary, SettingsPatch, SystemInfo, UpdateState } from '../shared/api.ts';
import type { BrowserState } from '../shared/browser.ts';
import type { AppError, Result } from '../shared/errors.ts';
import type { PiEvent, PiSessionStats, PiSlashCommand, PiState, QueueMode, ThinkingLevel } from '../shared/pi-types.ts';
import type { Tx } from './i18n.ts';
import type { ErrorAction } from './logic/errors.ts';
import type { ChangeTarget, ShownChanges } from './logic/review.ts';
import type { UserItem, EntryLog, Item, QueuedItem, Transcript } from './logic/transcript.ts';
import type { ModelGroup, PickerFilter } from './logic/models.ts';

export type ComposerAttachment =
  | { id: string; kind: 'upload'; token: string; name: string; size: number; fileKind: 'image' | 'text' }
  | { id: string; kind: 'chat'; sessionId: string; name: string }
  /** An element picked in the built-in browser; `url` is its page. */
  | { id: string; kind: 'element'; token: string; name: string; url: string };

/** A message as it was written in the composer; `mentions`: the picked paths in its text. */
export interface WrittenMessage { text: string; attachments: ComposerAttachment[]; mentions: string[] }

/**
 * Renderer state of one session (or of the draft: the empty chat before a session exists).
 * Features keep their own per-view state with `viewState` (src/renderer/ctx.ts).
 *
 * A product decision, not an omission: what was not sent (drafts, queued messages, comments on
 * changes, attached files) lives only while the app runs and is lost when it closes. Do not store it.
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
  /** What the agent does now, from `tracker`; null when idle or not known. */
  activity: Signal<Activity | null>;
  tracker: ActivityTracker;
  /** A message is on its way to pi (which may have to start first). */
  sending: Signal<boolean>;
  /** Messages given to pi that may still wait in its queue (src/renderer/queued.ts). */
  sent: Signal<WrittenMessage[]>;
  /** A message the user sent, shown until pi has it. */
  outgoing: Signal<UserItem | null>;
  /** pi runs a turn or a compaction, or the transcript still folds a turn; notifies only when it flips. */
  busy: ReadonlySignal<boolean>;
  /** Text of the first user message, whitespace collapsed (the title until the session file is indexed). */
  firstText: ReadonlySignal<string>;
  /** `sessions.open` has returned (the transcript reflects the file). */
  loaded: Signal<boolean>;
  loadError: Signal<AppError | null>;
  /** Composer text and attachments, kept per session. */
  draft: Signal<string>;
  attachments: Signal<ComposerAttachment[]>;
  /** Project folder, or null for a session without one. */
  project: Signal<string | null>;
  /** What the user picked in this view; a session started from it runs on that instead of the defaults. */
  choice: Signal<ModelChoice>;
}

export type LiveView = SessionView & { id: string };

export const isLive = (v: SessionView): v is LiveView => v.id !== null;

export interface AppService {
  settings: Signal<AppSettings | null>;
  secrets: Signal<SecretsStatus | null>;
  catalog: Signal<CatalogState | null>;
  updates: Signal<UpdateState>;
  system: Signal<SystemInfo | null>;
  /** Some provider can answer: it has a key (saved or in the environment) or the user added it. */
  hasKey: ReadonlySignal<boolean>;
  /** Ids of the providers that can answer (see `hasKey`). */
  keyed: ReadonlySignal<ReadonlySet<string>>;
  load(): Promise<void>;
  setSettings(patch: SettingsPatch): Promise<void>;
  refreshSecrets(): Promise<void>;
  refreshModels(): Promise<AppError | null>;
  model(ref: string | undefined): ModelInfo | undefined;
  keyFor(provider: string): boolean;
}

export interface AdoptOptions {
  project: string | null;
  /** The transcript the rebuild continues from (thinking durations, compaction estimate). */
  prev?: Transcript;
  /** User message text (with attachment blocks) to put into the composer. */
  prefill?: string | null;
}

export interface SessionsService {
  list: Signal<SessionSummary[]>;
  /** True once the first `list` reply has been applied (before it, an empty list means not loaded yet). */
  listed: ReadonlySignal<boolean>;
  projects: Signal<ProjectInfo[]>;
  byId: ReadonlySignal<Map<string, SessionSummary>>;
  /** null: the draft. */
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
  newSession(): Promise<void>;
  /** Opens the empty draft in a project folder, or without a folder for null. */
  newDraft(project: string | null): void;
  rename(id: string, name: string): Promise<void>;
  /** Deletes sessions and their files for good (the caller asks first); failures show as a toast. */
  remove(ids: readonly string[]): Promise<void>;
  /**
   * Starts a session in a project, or without a folder for null. It becomes active and takes the text,
   * attachments, model and effort of the empty chat it was started from, unless the user went elsewhere meanwhile.
   */
  startIn(project: string | null): Promise<LiveView | null>;
  /** Fills the view of an opened session (open, start, fork): entries, state, status, commands and stats. */
  adopt(opened: OpenedSession, options: AdoptOptions): LiveView;
  reopen(view: LiveView): Promise<void>;
  /** Reloads the transcript from the session's entries (only the entries appended since the last load). */
  rebuild(view: LiveView): Promise<void>;
  refreshStats(view: LiveView): Promise<void>;
  fail(view: SessionView, error: AppError): void;
  project(path: string | null): ProjectInfo | undefined;
}

export interface FavoritesService {
  /** Changes whenever the group may change (a picker recomputes on it). */
  version: ReadonlySignal<unknown>;
  /** The Favorites group for the picker's filter, or null when nothing was used lately. */
  group(lookup: (ref: string) => ModelInfo | undefined, filter: PickerFilter): ModelGroup | null;
}

export interface AgentService {
  send(view: SessionView, text: string, attachments: ComposerAttachment[], mentions: string[]): Promise<boolean>;
  setQueueMode(view: LiveView, item: QueuedItem, mode: QueueMode): Promise<void>;
  /** Takes a queued message out into the composer, as it was written, which also cancels it. False when it failed (shown as a toast) or the model already got it. */
  dequeue(view: LiveView, item: QueuedItem): Promise<boolean>;
  abort(view: LiveView): Promise<void>;
  setModel(view: SessionView, ref: string): Promise<void>;
  setEffort(view: SessionView, level: ThinkingLevel): Promise<void>;
  respondUi(view: LiveView, requestId: string, answer: { value?: string; confirmed?: boolean; cancelled?: boolean }): Promise<void>;
  /** The session's model, before it starts the picked one, else the default ('' when none is known). */
  effectiveModel(view: SessionView): string;
  /** The model the session should run on but cannot (its provider or key was removed), else null. */
  lostModel(view: SessionView): string | null;
}

/** The Changes panel. */
export interface ChangesService {
  /** What the session's panel compares; the whole branch at first. */
  target(view: SessionView): Signal<ChangeTarget>;
  /** null until loaded. */
  shown(view: SessionView): Signal<ShownChanges | null>;
  /** Name of the branch compared with when none is chosen; '' while it is not known or there is none. */
  defaultBase(view: SessionView): Signal<string>;
  refresh(view: LiveView): Promise<void>;
  /** Keeps the shown changes up to date until the returned function is called. */
  watch(view: LiveView): () => void;
}

export interface SubagentsService {
  /** Snapshots by subagent id, all depths, as the extension last reported them. */
  of(view: SessionView): Signal<Map<string, SubagentSnapshot>>;
  stop(view: LiveView, id: string): Promise<void>;
  /** Writes to a subagent from its panel (continuing it from its file if needed); false when it failed (shown as a toast). */
  send(view: LiveView, id: string, message: string): Promise<boolean>;
}

export interface ProcessesService {
  /** Every process the session's pi reported, by id; those of an earlier pi stay, ended. */
  of(view: SessionView): Signal<Map<string, ProcessSnapshot>>;
  stop(view: LiveView, id: string): Promise<void>;
}

/** The Background tasks tab: commands and subagents of the session. */
export interface BackgroundService {
  /** Opens the tab, with the card of process `processId` open when given. */
  show(view: SessionView, processId?: string): void;
}

export interface TasksService {
  /** As the session's file or the extension's last event has it. */
  of(view: SessionView): Signal<Task[]>;
}

export interface BrowserViewService {
  of(view: SessionView): Signal<BrowserState>;
}

/** Files picked from the "@" list (service `attachments`). */
export interface AttachmentsService {
  /** Paths picked in the view; one may have spaces, which otherwise end a mention. */
  picked(v: SessionView): ReadonlySet<string>;
  pick(v: SessionView, path: string): void;
  /** Picked paths mentioned in a prompt, sent as file attachments. */
  mentions(view: SessionView, text: string): string[];
  /** Forgets the picked paths after a sent prompt. */
  clear(view: SessionView): void;
}

export interface SettingsDialogService {
  /** @param focus What the section shows first (Providers: the provider whose key is missing). */
  open(section?: string, focus?: string | null): void;
  close(): void;
}

export interface ItemProps { it: Item; s: SessionView }
export interface ViewProps { s: SessionView }

/** An open tab of a right-sidebar panel. */
export interface PanelTab {
  id: string;
  title: Tx | string;
  tip?: string;
  /** False: another tab of the same panel is the one its component shows. */
  current?: boolean;
  loading?: boolean;
  /** The agent works in this tab. */
  agent?: { label: string; busy: boolean };
}
/** A tool of the right sidebar (`ui.panels`). Its component shows the panel's current tab and is mounted only while there is one. */
export interface PanelDef {
  label: Tx;
  icon: string;
  order?: number;
  /** The open tabs in this session. */
  tabs(s: SessionView): PanelTab[];
  /** Opens a tab from the "+" menu and the list of an empty sidebar; without it the panel is not offered there. */
  open?(s: SessionView): void;
  /** Whether `open` can work now; a tool that is not ready needs a started session. */
  ready?(s: SessionView): boolean;
  select?(s: SessionView, id: string): void;
  close(s: SessionView, id: string): void;
  component: ComponentType<ViewProps>;
  /** Controls in the sidebar's head while the panel is shown. */
  actions?: ComponentType<ViewProps>;
}
/** A sidebar link (`ui.sidebar`): `top` is a row under "New session", `head` an icon in the sidebar's top strip. */
export interface SidebarLink { label: Tx; icon: string; order?: number; place: 'top' | 'head'; hint?: string; run(): void }
/** A composer control (`ui.composer`). `above`: over the input box (status of the session); `left`, `right`: beside the input; `below`: the pickers row. */
export interface ComposerSlot { place: 'above' | 'left' | 'right' | 'below'; order?: number; component: ComponentType<ComposerSlotProps> }
export interface ComposerSlotProps { s: SessionView; api: ComposerApi }
export interface VoiceState { view: SessionView; phase: 'starting' | 'listening' | 'finishing' }
/** Dictation into a draft: one recording at a time. */
export interface VoiceService {
  /** The recording; null when there is none. */
  state: ReadonlySignal<VoiceState | null>;
  /** Starts or ends a recording. The text grows in the view's draft at the caret; an edit of the draft ends the recording. */
  toggle(view: SessionView): void;
  /** Resolves when the draft holds the final text. */
  stop(): Promise<void>;
}
export interface ComposerApi {
  insert(text: string): void;
  caret(): number;
  attach(a: ComposerAttachment): void;
  /** `at`: also moves the caret there. */
  focus(at?: number): void;
}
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
/** A completer (`ui.completers`) for tokens starting with `prefix`; `atStart`: the token starts the message. */
export interface Completer { prefix: string; order?: number; items(query: string, s: SessionView, atStart: boolean): Completion[] | Promise<Completion[]> }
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
export interface SettingsSection { order?: number; label: Tx; component: ComponentType<Record<string, never>> }
export interface EmptyCard { order?: number; component: ComponentType<ViewProps> }
export interface OverlayDef { order?: number; component: ComponentType<Record<string, never>> }
export interface ErrorActionProps { error: AppError; s?: SessionView | undefined }
/** The button an error card shows for its `ErrorAction` (`ui.errorActions`, keyed by the action). */
export interface ErrorActionDef { component: ComponentType<ErrorActionProps> }
/**
 * A window keyboard shortcut (`ui.keys`), dispatched by the shell from one listener in `order`.
 * `combo` is a lowercase `KeyboardEvent.key`, optionally prefixed with `mod+` (⌘ or Ctrl) or `mod+shift+`.
 */
export interface KeyBinding { combo: string; order?: number; run(e: KeyboardEvent): boolean }
/** A slash command run by the app (`commands`); others go to pi. */
export interface CommandDef {
  desc: Tx;
  /** Not offered in the draft, which has nothing to run it on. */
  needsSession?: boolean;
  run(s: SessionView, args: string): void | Promise<void>;
}

declare module './kernel.ts' {
  interface ServiceMap {
    app: AppService;
    sessions: SessionsService;
    agent: AgentService;
    favorites: FavoritesService;
    settings: SettingsDialogService;
    changes: ChangesService;
    subagents: SubagentsService;
    tasks: TasksService;
    processes: ProcessesService;
    background: BackgroundService;
    browser: BrowserViewService;
    attachments: AttachmentsService;
    seen: SeenService;
    voice: VoiceService;
  }
  interface RegistryMap {
    commands: CommandDef;
    /** Keyed by item kind, or `tool:<name>` / `custom:<customType>` for one tool or extension message. */
    'ui.items': ComponentType<ItemProps>;
    'ui.panels': PanelDef;
    'ui.composer': ComposerSlot;
    'ui.sidebar': SidebarLink;
    'ui.completers': Completer;
    'ui.overlays': OverlayDef;
    'ui.messageActions': MessageAction;
    'ui.empty': EmptyCard;
    'ui.settings': SettingsSection;
    'ui.errorActions': ErrorActionDef;
    'ui.keys': KeyBinding;
  }
  interface KernelEventMap {
    /** A pi event of a session, after the transcript queued it. */
    'pi/event': { view: LiveView; event: PiEvent };
    /** Items were added to a transcript; `before`: what it held, `at`: when the first of the changes came (epoch ms). */
    'items/added': { view: SessionView; before: readonly Item[]; at: number };
    /** A transcript was built from the session's entries, `log`. */
    'items/rebuilt': { view: LiveView; log: EntryLog };
    /** A view became active (also the draft). */
    'session/activated': { view: SessionView };
    /** A new session started (`startIn`). */
    'session/started': { view: LiveView };
    /** A turn settled and the transcript was rebuilt from the entries. */
    'turn/settled': { view: LiveView };
    /** The session's pi process crashed; an error card was added to its transcript. */
    'session/crashed': { view: LiveView };
    /** pi took a prompt of the session (started, queued or handled). */
    'prompt/sent': { view: LiveView };
  }
}

/** What the user has not seen yet (feature `seen`). */
export interface SeenService {
  /** A turn of the session ended while the user did not look at it. */
  unread(id: string): boolean;
  /** Id of the item the "New" line is above. */
  line(view: SessionView): ReadonlySignal<string | null>;
}

export type ErrorActionKey = Exclude<ErrorAction, null>;
