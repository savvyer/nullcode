/** The checkbox before a session's first message, and its mark after it (src/shared/sandbox.ts). */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect } from 'preact/hooks';
import type { SandboxStatus } from '../../shared/sandbox.ts';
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

/** Docker as last seen; null until the first answer. */
const status = signal<SandboxStatus | null>(null);
let checking = false;
/** Docker is often started after the app: the checkbox must come alive without a click. */
const RECHECK_MS = 3000;

async function check(): Promise<void> {
  if (checking) return;
  checking = true;
  const r = await call('sandbox.status').finally(() => { checking = false; });
  if (r.ok && JSON.stringify(r.value) !== JSON.stringify(status.value)) status.value = r.value;
}

/** Why the checkbox is off, or null when it can be used (also before the first answer: the main process checks again). */
function unavailable(): string | null {
  const docker = status.value?.docker ?? 'ready';
  if (docker === 'ready') return null;
  return docker === 'windows' ? L('Docker должен работать с Linux-контейнерами', 'Docker must run Linux containers') : L('Docker должен быть запущен', 'Docker must be running');
}

/** What the next first prompt asks for: the checkbox as it is shown. */
export const wantsSandbox = (): boolean => sandboxPref.value && unavailable() === null;

function setSandbox(on: boolean): void {
  sandboxPref.value = on;
  // Packages installed in the container are for Linux: in the project folder they would replace the user's own.
  if (on) worktreePref.value = true;
}

/** The first session waits for the image, which takes minutes. */
export async function announceFirstBuild(): Promise<void> {
  await check();
  if (status.value?.docker === 'ready' && !status.value.image) toast(L('Готовлю песочницу: в первый раз это займёт пару минут', 'Preparing the sandbox: the first time takes a few minutes'));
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
  return html`<${Checkbox} />`;
}

function Checkbox(): VNode {
  const reason = unavailable();
  useEffect(() => {
    void check();
    const again = () => void check();
    window.addEventListener('focus', again);
    const timer = setInterval(() => { if (!document.hidden && unavailable()) again(); }, RECHECK_MS);
    return () => {
      window.removeEventListener('focus', again);
      clearInterval(timer);
    };
  }, []);
  const title = reason ?? L('Агент работает в Linux-контейнере Docker, одном на проект: видит только папку проекта и ставит пакеты туда, а не на ваш компьютер.', 'The agent works in a Linux container of Docker, one per project: it sees only the project folder and installs packages there, not on your computer.');
  return html`<label class=${'pick wt' + (reason ? ' static off' : '')} title=${title}>
    <input type="checkbox" checked=${sandboxPref.value && !reason} disabled=${reason !== null} onChange=${(e: Event) => setSandbox((e.target as HTMLInputElement).checked)} />
    <span>${L('Sandbox', 'Sandbox')}</span></label>`;
}
