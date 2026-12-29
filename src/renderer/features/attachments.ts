import { signal } from '@preact/signals';
import { splitQuery } from '../../shared/fuzzy.ts';
import { sessionFolder } from '../../shared/worktrees.ts';
import { call } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { baseName, mentionedPaths, parentOf, visibleEntries } from '../logic/completer.ts';
import { errorText } from '../logic/errors.ts';
import { fmtWhen } from '../logic/format.ts';
import { type Completer, type Completion, type SessionView } from '../types.ts';
import { AttachButton, attachmentId } from '../ui/composer.ts';
import type { Context } from '../kernel.ts';
import { IC } from '../ui/kit/index.ts';

export function attachments(ctx: Context): void {
  const sessions = ctx.need('sessions');
  /** Paths inserted through the "@" list (sent as file attachments when mentioned). */
  const paths = viewState(() => signal<ReadonlySet<string>>(new Set()));
  const picked = (v: SessionView) => paths(v).value;
  const pick = (v: SessionView, path: string) => { if (!picked(v).has(path)) paths(v).value = new Set([...picked(v), path]); };
  ctx.provide('attachments', {
    picked,
    pick,
    mentions: (v, text) => mentionedPaths(text, picked(v)),
    clear: (v) => { paths(v).value = new Set(); },
  });
  // The text moves from the empty chat to the session started from it.
  ctx.on('session/started', ({ view }) => { for (const p of picked(sessions.draft)) pick(view, p); });
  const completer: Completer = {
    prefix: '@',
    order: 20,
    async items(q, s) {
      const out: Completion[] = [];
      const { dir, rest } = splitQuery(q);
      const project = s.project.value;
      const folder = sessionFolder(sessions.summary(s.id), project);
      if (folder) {
        const r = await call('files.list', { projectPath: folder, query: dir + rest, limit: 30 });
        if (r.ok) {
          for (const e of visibleEntries(r.value.entries, q, 30)) {
            out.push({ key: e.path, section: L('Файлы и папки', 'Files and folders'), icon: e.dir ? IC.folder : IC.file, label: baseName(e.path), hint: parentOf(e.path) || './', insert: '@' + e.path + (e.dir ? '' : ' '), keepOpen: e.dir, after: () => pick(s, e.path) });
          }
        } else out.push({ key: 'files-error', section: L('Файлы и папки', 'Files and folders'), icon: IC.warn, label: tx(errorText(r.error).title), hint: r.error.code, disabled: true });
      }
      if (!dir) {
        const now = Date.now();
        const chats = sessions.list.value
          .filter((x) => x.id !== s.id && x.persisted && (project ? x.kind === 'project' && x.project === project : x.kind === 'nofolder') && sessions.title(x.id).toLowerCase().includes(rest.toLowerCase()))
          .slice(0, 6);
        for (const c of chats) {
          const title = sessions.title(c.id);
          out.push({ key: 'chat:' + c.id, section: project ? L('Чаты проекта', 'Project chats') : L('Чаты', 'Chats'), icon: IC.chat, label: title, hint: fmtWhen(c.modifiedAt, now, locale.value), pick: (api) => api.attach({ id: attachmentId(), kind: 'chat', sessionId: c.id, name: title }) });
        }
      }
      return out;
    },
  };
  ctx.register('ui.composer', 'attach', { place: 'inside', order: 10, component: AttachButton });
  ctx.register('ui.completers', '@', completer);
}
