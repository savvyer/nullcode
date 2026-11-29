/**
 * The Worktree control under the composer (feature `worktrees`): a checkbox while a project session
 * in a git repository has no message yet, and the session's branch once it works in a worktree.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import type { GitInfo } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L } from '../i18n.ts';
import { store } from '../store.ts';
import type { ComposerSlotProps, SessionView } from '../types.ts';
import { I, IC } from './icons.ts';

const PREF_KEY = 'nc.worktree';

/** The checkbox, kept across sessions and launches as Claude Code keeps it. */
export const worktreePref = signal<boolean>(store.get(PREF_KEY, false));

/** Repositories of project folders, fetched when the control shows a folder. */
export const gitInfos = signal<ReadonlyMap<string, GitInfo>>(new Map());

/** Asks the main process for a folder's repository (again on every call: the branch may have changed). */
export async function loadGit(project: string): Promise<void> {
  const r = await call('projects.git', { path: project });
  if (!r.ok) return;
  const next = new Map(gitInfos.value);
  next.set(project, r.value);
  gitInfos.value = next;
}

/** A worktree can be made for the folder: a repository with a commit. */
export const worktreeable = (git: GitInfo | undefined): git is GitInfo => git?.repo === true && git.hasCommits;

/** The view's session has no message yet, so its first prompt may still move it into a worktree. */
export function isFresh(s: SessionView): boolean {
  if (s.id !== null && svc('sessions')?.summary(s.id)?.persisted) return false;
  return !s.t.value.items.some((i) => i.kind === 'user');
}

export function WorktreeToggle({ s }: ComposerSlotProps): VNode | null {
  const project = s.project.value;
  const tree = s.id ? svc('sessions')?.summary(s.id)?.worktree : null;
  const fresh = isFresh(s);
  useEffect(() => {
    if (project && fresh && !tree) void loadGit(project);
  }, [project, fresh, tree]);
  if (tree) {
    return html`<span class="pick static wt" title=${L(`Своя копия репозитория: ${tree.path}`, `Its own copy of the repository: ${tree.path}`)}>
      <${I} d=${IC.branch} /><span class="pick-t">${tree.branch}</span></span>`;
  }
  const git = project ? gitInfos.value.get(project) : undefined;
  if (!project || !fresh || !worktreeable(git)) return null;
  const forced = git.otherBranch;
  const title = forced
    ? L(`Сейчас в папке проекта ветка ${git.branch ?? '(без ветки)'}, а не ${git.defaultBranch}: в ней, возможно, работает другой агент. Сессия получит свой worktree от ${git.defaultBranch}.`,
      `The project folder is on ${git.branch ?? 'a detached HEAD'}, not ${git.defaultBranch}: another agent may be working there. The session gets its own worktree from ${git.defaultBranch}.`)
    : L(`Сессия работает в своей копии репозитория (git worktree) на новой ветке от ${git.defaultBranch ?? 'HEAD'}, и параллельные сессии не правят одни и те же файлы.`,
      `The session works in its own copy of the repository (git worktree) on a new branch from ${git.defaultBranch ?? 'HEAD'}, so parallel sessions do not edit the same files.`);
  const toggle = (e: Event) => {
    worktreePref.value = (e.target as HTMLInputElement).checked;
    store.set(PREF_KEY, worktreePref.value);
  };
  return html`<label class=${'pick wt' + (forced ? ' static' : '')} title=${title}>
    <input type="checkbox" checked=${forced || worktreePref.value} disabled=${forced} onChange=${toggle} />
    <span>Worktree</span></label>`;
}
