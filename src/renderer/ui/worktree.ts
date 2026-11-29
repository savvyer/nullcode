/**
 * The Worktree control under the composer (feature `worktrees`): a checkbox while a project session
 * in a git repository has no message yet, and the session's branch once it works in a worktree.
 * The main process decides (src/shared/worktrees.ts); the checkbox is only the user's request.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import { canWorktree, onOtherBranch, type GitInfo } from '../../shared/worktrees.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L } from '../i18n.ts';
import { store } from '../store.ts';
import type { ComposerSlotProps } from '../types.ts';
import { I, IC } from './icons.ts';

/** Storage key of the checkbox (`persist` in the feature). */
export const WORKTREE_PREF_KEY = 'nc.worktree';

/** The checkbox, kept across sessions and launches as Claude Code keeps it. */
export const worktreePref = signal<boolean>(store.get(WORKTREE_PREF_KEY, false));

/** Repositories of project folders, fetched when the control shows a folder. */
const gitInfos = signal<ReadonlyMap<string, GitInfo>>(new Map());
const loading = new Set<string>();

/** Asks the main process for a folder's repository again (the branch may have changed); one request per folder at a time. */
async function loadGit(project: string): Promise<void> {
  if (loading.has(project)) return;
  loading.add(project);
  const r = await call('projects.git', { path: project }).finally(() => loading.delete(project));
  if (!r.ok) return;
  const old = gitInfos.value.get(project);
  if (old && JSON.stringify(old) === JSON.stringify(r.value)) return;
  gitInfos.value = new Map(gitInfos.value).set(project, r.value);
}

export function WorktreeToggle({ s }: ComposerSlotProps): VNode | null {
  const project = s.project.value;
  const summary = s.id ? svc('sessions')?.summary(s.id) : undefined;
  const tree = summary?.worktree;
  // A session that has a message can no longer move.
  const fresh = !summary?.persisted && !s.t.value.items.some((i) => i.kind === 'user');
  useEffect(() => {
    if (project && fresh && !tree) void loadGit(project);
  }, [project, fresh, tree]);
  if (tree) {
    return html`<span class="pick static wt" title=${L(`Своя копия репозитория: ${tree.root}`, `Its own copy of the repository: ${tree.root}`)}>
      <${I} d=${IC.branch} /><span class="pick-t">${tree.branch}</span></span>`;
  }
  const git = project ? gitInfos.value.get(project) : undefined;
  if (!project || !fresh || !git || !canWorktree(git)) return null;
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
