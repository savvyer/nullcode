/** The main process decides (src/shared/worktrees.ts); the checkbox is only the user's request. */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import { canWorktree, onOtherBranch, sessionFolder, type GitInfo } from '../../shared/worktrees.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, T } from '../i18n.ts';
import { store } from '../store.ts';
import type { ComposerSlotProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { openMenu } from './menu.ts';
import { persist, toast } from './state.ts';
import { copyText } from './widgets.ts';

const PREF_KEY = 'nc.worktree';

/** The checkbox, kept across sessions and launches as Claude Code keeps it. */
export const worktreePref = signal<boolean>(store.get(PREF_KEY, false));
persist(worktreePref, PREF_KEY);

const gitInfos = signal<ReadonlyMap<string, GitInfo>>(new Map());
const loading = new Set<string>();
const loadedAt = new Map<string, number>();
/** Focus comes often (a dialog, a menu, switching windows) and each read runs several git commands. */
const FOCUS_RELOAD_MS = 5000;

/** Asks the main process for a folder's repository again (the branch may have changed); one request per folder at a time. */
async function loadGit(folder: string, minAge = 0): Promise<void> {
  if (loading.has(folder) || Date.now() - (loadedAt.get(folder) ?? 0) < minAge) return;
  loading.add(folder);
  const r = await call('projects.git', { path: folder }).finally(() => loading.delete(folder));
  loadedAt.set(folder, Date.now());
  if (!r.ok) return;
  const old = gitInfos.value.get(folder);
  if (old && JSON.stringify(old) === JSON.stringify(r.value)) return;
  gitInfos.value = new Map(gitInfos.value).set(folder, r.value);
}

/** A session that has a message can no longer move into a worktree or a sandbox. */
export function canMove(s: ComposerSlotProps['s']): boolean {
  return !(s.id && svc('sessions').summary(s.id)?.persisted) && !s.t.value.items.some((i) => i.kind === 'user');
}

/** Reads what BranchPicker keeps loaded: a fresh session's folder is the project folder. */
export function WorktreeToggle({ s }: ComposerSlotProps): VNode | null {
  const project = s.project.value;
  const summary = s.id ? svc('sessions').summary(s.id) : undefined;
  const git = project ? gitInfos.value.get(project) : undefined;
  if (summary?.worktree || !project || !canMove(s) || !git || !canWorktree(git)) return null;
  const forced = onOtherBranch(git);
  const title = forced
    ? L(`Сейчас в папке проекта ветка ${git.branch ?? '(без ветки)'}, а не ${git.defaultBranch}: в ней, возможно, работает другой агент. Сессия получит свой worktree от ${git.defaultBranch}.`,
      `The project folder is on ${git.branch ?? 'a detached HEAD'}, not ${git.defaultBranch}: another agent may be working there. The session gets its own worktree from ${git.defaultBranch}.`)
    : L(`Сессия работает в своей копии репозитория (git worktree) на новой ветке от ${git.defaultBranch ?? 'HEAD'}, и параллельные сессии не правят одни и те же файлы.`,
      `The session works in its own copy of the repository (git worktree) on a new branch from ${git.defaultBranch ?? 'HEAD'}, so parallel sessions do not edit the same files.`);
  return html`<label class=${'pick wt' + (forced ? ' static' : '')} title=${title}>
    <input type="checkbox" checked=${forced || worktreePref.value} disabled=${forced} onChange=${(e: Event) => { worktreePref.value = (e.target as HTMLInputElement).checked; }} />
    <span>${L('Worktree', 'Worktree')}</span></label>`;
}

/** The branch of the folder the session works in, read again after each turn and on return to the window: the user or the agent may switch it. */
export function BranchPicker({ s }: ComposerSlotProps): VNode | null {
  const summary = s.id ? svc('sessions').summary(s.id) : undefined;
  // A session without a project folder has none of the user's repositories; userData may still lie in one (a home folder under git).
  const folder = summary?.kind === 'nofolder' ? null : sessionFolder(summary, s.project.value);
  const busy = s.busy.value;
  useEffect(() => {
    if (!folder || busy) return;
    void loadGit(folder);
    const again = () => void loadGit(folder, FOCUS_RELOAD_MS);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [folder, busy]);
  const git = folder ? gitInfos.value.get(folder) : undefined;
  if (!folder || !git?.root) return null;
  const branch = git.branch;
  const tree = summary?.worktree;
  const title = (branch ? L(`Ветка ${branch}`, `Branch ${branch}`) : L('HEAD не на ветке', 'HEAD is not on a branch'))
    + (tree ? L(` в своей копии репозитория: ${tree.root}`, ` in its own copy of the repository: ${tree.root}`) : '');
  const copy = async () => {
    if (!(await copyText(branch!))) toast(L('Не удалось скопировать', 'Copy failed'));
  };
  const terminal = async () => {
    const r = await call('projects.openTerminal', { path: folder });
    if (!r.ok) toast(r.error);
  };
  const show = (e: MouseEvent) => openMenu(e, L('Ветка', 'Branch'), [
    ...(branch ? [{ label: T('Копировать название', 'Copy name'), icon: IC.copy, run: () => void copy() }] : []),
    { label: T('Открыть в терминале', 'Open in terminal'), icon: IC.term, run: () => void terminal() },
  ]);
  const text = branch ?? L('без ветки', 'detached');
  return html`<button class="pick git-br" title=${title} aria-label=${L('Ветка: ', 'Branch: ') + text} aria-haspopup="menu" onClick=${show}>
    <${I} d=${IC.branch} /><span class="pick-t">${text}</span></button>`;
}
