/** The checkbox before a session's first message, and its mark after it (src/shared/sandbox.ts). */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, T } from '../i18n.ts';
import { store } from '../store.ts';
import type { ComposerSlotProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { openMenu } from './menu.ts';
import { confirmAsk } from './modals.ts';
import { persist, toast } from './state.ts';
import { worktreePref } from './worktree.ts';

const PREF_KEY = 'nc.sandbox';

/** Kept across sessions and launches, as the Worktree checkbox is. */
export const sandboxPref = signal<boolean>(store.get(PREF_KEY, false));
persist(sandboxPref, PREF_KEY);

async function setSandbox(on: boolean): Promise<void> {
  sandboxPref.value = on;
  if (!on) return;
  // Packages installed in the container are for Linux: in the project folder they would replace the user's own.
  worktreePref.value = true;
  const r = await call('sandbox.status');
  if (r.ok && r.value.docker === 'ready') return;
  sandboxPref.value = false;
  toast(r.ok ? { code: 'docker-unavailable', message: '' } : r.error);
}

/** The first session waits for the image, which takes minutes. */
export async function announceFirstBuild(): Promise<void> {
  const r = await call('sandbox.status');
  if (r.ok && r.value.docker === 'ready' && !r.value.image) toast(L('Готовлю песочницу: в первый раз это займёт пару минут', 'Preparing the sandbox: the first time takes a few minutes'));
}

function askReset(sessionId: string): void {
  confirmAsk.value = {
    title: L('Сбросить песочницу?', 'Reset the sandbox?'),
    text: L('Удалится контейнер проекта со всем, что в нём установлено. Чаты, worktree и файлы проекта останутся; следующая сессия создаст контейнер заново.', 'The project\'s container is deleted with everything installed in it. Chats, worktrees and project files stay; the next session makes a new container.'),
    ok: L('Сбросить', 'Reset'),
    run: async () => {
      const r = await call('sandbox.reset', { sessionId });
      toast(r.ok ? L('Песочница сброшена', 'Sandbox reset') : r.error);
    },
  };
}

export function SandboxToggle({ s }: ComposerSlotProps): VNode | null {
  const summary = s.id ? svc('sessions').summary(s.id) : undefined;
  if (summary?.sandbox) {
    const show = (e: MouseEvent) => openMenu(e, L('Песочница', 'Sandbox'), [{ label: T('Сбросить песочницу', 'Reset the sandbox'), icon: IC.trash, run: () => askReset(summary.id) }]);
    return html`<button class="pick wt" title=${L('Агент работает в контейнере Docker: видит только папку проекта', 'The agent works in a Docker container: it sees only the project folder')} aria-haspopup="menu" onClick=${show}><${I} d=${IC.shield} /><span>${L('Sandbox', 'Sandbox')}</span></button>`;
  }
  // A session that has a message can no longer move.
  if (summary?.persisted || s.t.value.items.some((i) => i.kind === 'user')) return null;
  return html`<label class="pick wt" title=${L('Агент работает в Linux-контейнере Docker, одном на проект: видит только папку проекта и ставит пакеты туда, а не на ваш компьютер.', 'The agent works in a Linux container of Docker, one per project: it sees only the project folder and installs packages there, not on your computer.')}>
    <input type="checkbox" checked=${sandboxPref.value} onChange=${(e: Event) => void setSandbox((e.target as HTMLInputElement).checked)} />
    <span>${L('Sandbox', 'Sandbox')}</span></label>`;
}
