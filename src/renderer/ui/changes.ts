import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { CHANGE_SCOPES, type ChangeAction, type ChangeScope, type ChangeSet, type FileChange } from '../../shared/changes.ts';
import { numberLines, type Hunk, type NumberedLine } from '../../shared/diff.ts';
import type { Result } from '../../shared/errors.ts';
import { call } from '../bridge.ts';
import { svc, viewState } from '../ctx.ts';
import { L, locale, ruCount } from '../i18n.ts';
import { baseName, parentOf } from '../logic/completer.ts';
import { isInDiff, isSameLine, openAtFirst, reviewMessage, type LineRef, type ReviewComment } from '../logic/review.ts';
import { store } from '../store.ts';
import { isLive, type LiveView, type ViewProps } from '../types.ts';
import { DiffStat, ErrorCard } from './items.ts';
import { Button, I, IC, IconButton, type MenuItem, openMenu, PickButton, useAutoGrow } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { composer, copyOrToast, MOD, panelMax, persist, toast } from './state.ts';

const wrap = signal<boolean>(store.get('nc.changesWrap', true));
persist(wrap, 'nc.changesWrap');

/** Files the user opened (true) or closed (false) themself, by id. */
const toggled = viewState(() => signal<ReadonlyMap<string, boolean>>(new Map()));

/** A comment being written; its text outlives the box, which goes away with the panel, the scope or a closed file. */
interface Draft { id: number; path: string; line: LineRef | null; text: string; focus: boolean }
const drafts = viewState(() => signal<Draft[]>([]));
/** Comments that were not sent yet. */
const comments = viewState(() => signal<ReviewComment[]>([]));
let seq = 0;

function scopeText(scope: ChangeScope): { label: string; hint: string; empty: string } {
  switch (scope) {
    case 'turn': return { label: L('Последний ход', 'Last turn'), hint: L('правки агента', 'agent\'s edits'), empty: L('После вашего последнего сообщения агент не правил файлы.', 'The agent has edited no files since your last message.') };
    case 'session': return { label: L('Вся сессия', 'Session'), hint: L('правки агента', 'agent\'s edits'), empty: L('Правок в этой сессии пока нет.', 'No edits in this session yet.') };
    case 'unstaged': return { label: L('Не в индексе', 'Unstaged'), hint: 'git', empty: L('Все изменения в индексе или закоммичены.', 'Everything is staged or committed.') };
    case 'staged': return { label: L('В индексе', 'Staged'), hint: 'git', empty: L('В индексе ничего нет.', 'Nothing is staged.') };
    case 'branch': return { label: L('Вся ветка', 'Branch'), hint: 'git', empty: L('Ветка не отличается от основной.', 'The branch does not differ from the default one.') };
  }
}

const NOTES: Record<NonNullable<FileChange['note']>, () => string> = {
  binary: () => L('Для этого файла нет текстового диффа.', 'There is no text diff for this file.'),
  'too-large': () => L('Файл слишком большой для диффа.', 'The file is too large for a diff.'),
  'no-snapshot': () => L('Прежнее содержимое не сохранено: нет диффа и отката.', 'The old content was not stored: no diff and no revert.'),
  unreadable: () => L('Файл не удалось прочитать.', 'The file could not be read.'),
};

const STATUS: Record<FileChange['status'], { letter: string; text: () => string }> = {
  added: { letter: 'A', text: () => L('Новый файл', 'New file') },
  modified: { letter: 'M', text: () => L('Изменён', 'Modified') },
  deleted: { letter: 'D', text: () => L('Удалён', 'Deleted') },
  renamed: { letter: 'R', text: () => L('Переименован', 'Renamed') },
  conflict: { letter: '!', text: () => L('Конфликт слияния', 'Merge conflict') },
};

const filesText = (n: number): string => L(ruCount(n, 'файл', 'файла', 'файлов'), `${n} ${n === 1 ? 'file' : 'files'}`);

const named = (files: FileChange[]): string => (files.length === 1 ? files[0]!.path : filesText(files.length));

/** The warning that `n` of the files are new, so undoing their changes deletes them. */
function deletes(files: FileChange[], n: number): string {
  if (n === 0) return '';
  return files.length === 1 ? L('Это новый файл, он будет удалён. ', 'This file is new and will be deleted. ') : L(`Новых файлов, которые будут удалены: ${n}. `, `New files that will be deleted: ${n}. `);
}

/** What the user does with the shown changes; every action ends with a fresh list. */
function actionsOf(s: LiveView, scope: ChangeScope) {
  const changes = svc('changes');
  const done = async (r: Result<unknown>, files: FileChange[]) => {
    const shown = changes.shown(s).value?.result;
    const at = shown?.ok ? shown.value.files.findIndex((f) => f.id === files[0]?.id) : -1;
    await changes.refresh(s);
    // The pressed button may be gone with its file or hunk: the focus goes to what took its place.
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const heads = document.querySelectorAll<HTMLElement>('.chg-open');
      (heads[Math.min(Math.max(at, 0), heads.length - 1)] ?? document.querySelector<HTMLElement>('.chg-bar button'))?.focus();
    });
    if (r.ok) return;
    if (r.error.code === 'conflict') toast(L('Файлы успели измениться: список обновлён, проверьте его и повторите.', 'The files have changed meanwhile: the list is up to date again, check it and retry.'));
    else if (r.error.code === 'busy') toast(L('Агент работает: сбросить изменения можно после конца хода.', 'The agent is working: undo changes once the turn ends.'));
    else toast(r.error);
  };
  const apply = async (action: ChangeAction, files: FileChange[], hunk?: string) =>
    done(await call('changes.apply', { sessionId: s.id, action, files: files.map((f) => f.id), ...(hunk ? { hunk } : {}) }), files);
  const discard = (files: FileChange[], hunk?: string) => {
    confirmAsk.value = {
      title: hunk ? L('Сбросить этот фрагмент?', 'Discard this hunk?') : L('Сбросить изменения?', 'Discard changes?'),
      text: `${named(files)}. ${deletes(files, files.filter((f) => f.untracked).length)}${L('Вернуть изменения будет нельзя.', 'This cannot be undone.')}`,
      ok: L('Сбросить', 'Discard'),
      run: () => apply('discard', files, hunk),
    };
  };
  const revertNow = async (files: FileChange[], force: boolean): Promise<void> => {
    const r = await call('checkpoints.revert', { sessionId: s.id, checkpointIds: files.map((f) => f.checkpoint!), ...(force ? { force: true } : {}) });
    await done(r, files);
    const conflicts = r.ok ? files.filter((f) => r.value.conflicts.includes(f.checkpoint!)) : [];
    if (conflicts.length === 0) return;
    confirmAsk.value = {
      title: L('Откатить всё равно?', 'Revert anyway?'),
      text: `${conflicts.map((f) => f.path).join(', ')}: ${L('после правки агента содержимое изменилось. Откат сотрёт и эти изменения.', 'changed after the agent\'s edit. Reverting erases those changes too.')}`,
      ok: L('Откатить', 'Revert'),
      run: () => revertNow(conflicts, true),
    };
  };
  const revert = (files: FileChange[]) => {
    confirmAsk.value = {
      title: L('Откатить правки агента?', 'Revert the agent\'s edits?'),
      text: `${named(files)}: ${scope === 'turn' ? L('всё вернётся к состоянию до вашего последнего сообщения.', 'back to the state before your last message.') : L('всё вернётся к состоянию до первой правки в этой сессии.', 'back to the state before the first edit of this session.')} ${deletes(files, files.filter((f) => f.status === 'added').length)}`,
      ok: L('Откатить', 'Revert'),
      run: () => revertNow(files, false),
    };
  };
  return { apply, discard, revert };
}
type Actions = ReturnType<typeof actionsOf>;

function CommentBox({ draft, where, review }: { draft: Draft; where?: string; review: Review }): VNode {
  const [text, setText] = useState(draft.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, [text]);
  useEffect(() => {
    if (draft.focus) ref.current?.focus();
    draft.focus = false;
  }, []);
  const close = () => {
    leave(ref.current);
    review.drop(draft);
  };
  const add = () => {
    if (!text.trim()) return;
    review.add({ path: draft.path, line: draft.line, text: text.trim() });
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && !e.shiftKey) {
      add();
      if (e.metaKey || e.ctrlKey) review.send();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onInput = (e: Event) => {
    draft.text = (e.target as HTMLTextAreaElement).value;
    setText(draft.text);
  };
  return html`<div class="chg-cm edit">
    ${where && html`<div class="p-note">${where}</div>`}
    <textarea ref=${ref} rows="1" aria-label=${L('Комментарий', 'Comment')} placeholder=${L('Что здесь изменить?', 'What should change here?')} value=${text} onInput=${onInput} onKeyDown=${onKey}></textarea>
    <div class="row"><${Button} small kind="primary" disabled=${!text.trim()} onClick=${add}>${L('Добавить', 'Add')}<//><${Button} small onClick=${close}>${L('Отмена', 'Cancel')}<//></div>
  </div>`;
}

/** Focuses what a comment is on before the comment goes away with the focus in it: its line, its file, or the panel. */
function leave(el: Element | null | undefined): void {
  (el?.closest('.cl')?.querySelector<HTMLElement>('.cl-n') ?? el?.closest('.chg-f')?.querySelector<HTMLElement>('.chg-open') ?? el?.closest('.chg')?.querySelector<HTMLElement>('.chg-bar button'))?.focus();
}

function CommentCard({ c, where, onRemove }: { c: ReviewComment; where?: string; onRemove: () => void }): VNode {
  return html`<div class="chg-cm"><${I} d=${IC.chat} /><div class="chg-cm-t">${where && html`<div class="p-note">${where}</div>`}${c.text}</div>
    <${IconButton} small icon=${IC.x} label=${L('Удалить комментарий', 'Delete the comment')} onClick=${(e: MouseEvent) => { leave(e.currentTarget as Element); onRemove(); }} /></div>`;
}

function LineText({ line }: { line: NumberedLine }): VNode {
  const { text, mark } = line;
  if (!mark || mark[0] === mark[1]) return html`<span class="cl-t">${text || ' '}</span>`;
  return html`<span class="cl-t">${text.slice(0, mark[0])}<mark>${text.slice(...mark)}</mark>${text.slice(mark[1])}</span>`;
}

const SIGNS = { add: '+', del: '−', ctx: '', hunk: '' } as const;

function HunkView({ hunk, line, children }: { hunk: Hunk; line: (l: NumberedLine, index: number) => ComponentChildren; children?: ComponentChildren }): VNode {
  const lines = useMemo(() => numberLines(hunk), [hunk]);
  return html`<div class="chg-hunk"><div class="chg-hh"><span class="chg-sec">${L('Строка', 'Line')} ${hunk.newStart || hunk.oldStart}${hunk.section && ` · ${hunk.section}`}</span>${children}</div></div>
    ${lines.map((l, i) => html`<div key=${i} class=${`cl ${l.kind}`}>${line(l, i)}<span class="cl-s">${SIGNS[l.kind]}</span><${LineText} line=${l} /></div>`)}`;
}

/** Arrow keys go from line to line: one Tab stop per file. */
function onGutterKey(e: KeyboardEvent): void {
  const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
  const at = (e.target as Element).closest('.cl-n');
  if (!step || !at) return;
  const all = [...(e.currentTarget as Element).querySelectorAll<HTMLElement>('.cl-n')];
  all[all.indexOf(at as HTMLElement) + step]?.focus();
  e.preventDefault();
}

function FileSection({ s, f, scope, open, act, review }: { s: LiveView; f: FileChange; scope: ChangeScope; open: boolean; act: Actions; review: Review }): VNode {
  const status = STATUS[f.status];
  const section = useRef<HTMLElement>(null);
  const mine = comments(s).value.filter((c) => c.path === f.path);
  const writing = drafts(s).value.filter((d) => d.path === f.path);
  const toggle = () => {
    toggled(s).value = new Map(toggled(s).value).set(f.id, !open);
    // A header stuck over a long diff would otherwise leave the user in another file.
    if (open) requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'nearest' }));
  };
  const inProject = !f.path.startsWith('../') && f.path !== f.file;
  const canDiscard = scope === 'unstaged' && f.status !== 'conflict';
  const stage = f.status === 'conflict' ? L('Отметить конфликт решённым', 'Mark the conflict resolved') : L('В индекс', 'Stage');
  const comment = () => {
    if (!open) toggle();
    review.write(f.path, null);
  };
  const reveal = async () => {
    const r = await call('changes.reveal', { sessionId: s.id, file: f.file });
    if (!r.ok) toast(r.error);
  };
  const menu = (e: MouseEvent) => openMenu(e, f.path, [
    { label: L('Комментарий к файлу', 'Comment on the file'), icon: IC.chat, run: comment },
    ...(inProject && f.status !== 'deleted' ? [{ label: L('Упомянуть в сообщении', 'Mention in the message'), icon: IC.file, run: () => mention(s, f.path) }] : []),
    { label: L('Копировать путь', 'Copy path'), icon: IC.copy, divider: true, run: () => void copyOrToast(f.path) },
    { label: L('Копировать полный путь', 'Copy full path'), icon: IC.copy, run: () => void copyOrToast(f.file) },
    ...(f.status !== 'deleted' ? [{ label: L('Показать в папке', 'Show in folder'), icon: IC.folder, run: () => void reveal() }] : []),
  ]);
  const notes = (on: (line: LineRef | null) => boolean) => [
    ...mine.filter((c) => on(c.line)).map((c) => html`<${CommentCard} key=${c.id} c=${c} onRemove=${() => review.remove(c.id)} />`),
    ...writing.filter((d) => on(d.line)).map((d) => html`<${CommentBox} key=${d.id} draft=${d} review=${review} />`),
  ];
  const noted = mine.length + writing.length > 0;
  const line = (l: NumberedLine, first: boolean) => {
    const here = !noted ? [] : notes((at) => isSameLine(at, l));
    return html`<button class="cl-n" tabindex=${first ? 0 : -1} aria-label=${L(`Комментарий к строке ${l.no}`, `Comment on line ${l.no}`)} onClick=${() => review.write(f.path, l)}><span>${l.no}</span><${I} d=${IC.chat} /></button>
      ${here.length > 0 && html`<div class="chg-cms">${here}</div>`}`;
  };
  // Preact skips an element it was given before: typing, folding or commenting elsewhere must not draw thousands of lines.
  const code = useMemo(() => html`<div class="chg-code" onKeyDown=${onGutterKey}>${f.hunks.map((h, i) => html`<${HunkView} key=${h.id ?? i} hunk=${h} line=${(l: NumberedLine, at: number) => line(l, i === 0 && at === 0)}>${h.id && f.hunks.length > 1 && html`
    ${scope === 'unstaged' && html`<${Button} kind="quiet" onClick=${() => act.discard([f], h.id!)}>${L('Сбросить', 'Discard')}<//>`}
    ${(scope === 'unstaged' || scope === 'staged') && html`<${Button} kind="quiet" onClick=${() => void act.apply(scope === 'unstaged' ? 'stage' : 'unstage', [f], h.id!)}>${scope === 'unstaged' ? L('В индекс', 'Stage') : L('Из индекса', 'Unstage')}<//>`}`}<//>`)}</div>`,
  [s, f, scope, locale.value, [...mine, ...writing].map((c) => c.id).join()]);
  const undo = scope === 'unstaged' ? L('Сбросить изменения файла', 'Discard the file\'s changes') : L('Откатить файл', 'Revert the file');
  return html`<section class="chg-f" aria-label=${f.path} ref=${section}>
    <div class="chg-h" onContextMenu=${menu}>
      <button class="chg-open" aria-expanded=${open} data-tip=${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} onClick=${toggle}>
        <${I} d=${open ? IC.chevDown : IC.chev} />
        <span class=${`chg-st ${f.status}`} role="img" aria-label=${status.text()} data-tip=${status.text()}>${status.letter}</span>
        <span class="chg-p"><span class="chg-dir">${parentOf(f.path)}</span><span class="chg-name">${baseName(f.path)}</span></span>
        ${(mine.length > 0 || writing.some((d) => d.text)) && html`<${I} d=${IC.chat} />`}
        <${DiffStat} added=${f.add} removed=${f.del} />
      </button>
      ${(f.checkpoint || canDiscard) && html`<${IconButton} small icon=${IC.undo} label=${undo} onClick=${() => (canDiscard ? act.discard([f]) : act.revert([f]))} />`}
      ${scope === 'unstaged' && html`<${IconButton} small icon=${IC.plus} label=${stage} onClick=${() => void act.apply('stage', [f])} />`}
      ${scope === 'staged' && f.status !== 'conflict' && html`<${IconButton} small icon=${IC.minus} label=${L('Убрать из индекса', 'Unstage')} onClick=${() => void act.apply('unstage', [f])} />`}
      <${IconButton} small icon=${IC.more} label=${L('Ещё', 'More')} aria-haspopup="menu" onClick=${menu} />
    </div>
    ${open && html`<div class=${`chg-b${wrap.value ? ' wrap' : ''}`}>
      ${notes((at) => at === null)}
      ${f.hunks.length === 0 && html`<div class="p-note chg-note">${f.note ? NOTES[f.note]() : f.status === 'conflict' ? L('Файл не слит: решите конфликт в нём.', 'The file is unmerged: resolve the conflict in it.') : f.status === 'renamed' ? `${f.oldPath} → ${f.path}` : L('Содержимое не изменилось: пустой файл или другие права.', 'No content changed: an empty file or other permissions.')}</div>`}
      ${code}
    </div>`}
  </section>`;
}

interface Review {
  /** Opens a box for a comment, or goes to the one already open there. */
  write(path: string, line: LineRef | null): void;
  drop(draft: Draft): void;
  add(c: Omit<ReviewComment, 'id'>): void;
  remove(id: number): void;
  send(): void;
}

function mention(s: LiveView, path: string): void {
  // A path with spaces is a mention only when it was picked (service `attachments`).
  svc('attachments').pick(s, path);
  panelMax.value = false;
  composer.api?.insert(`@${path} `);
}

export function ChangesPanel({ s }: ViewProps): VNode {
  const changes = svc('changes');
  const scope = changes.scope.value;
  const live = isLive(s) ? s : null;
  const git = scope !== 'turn' && scope !== 'session';
  // The agent's edits come from its process, which is there once the session is open.
  const ready = git || s.loaded.value;
  useEffect(() => {
    if (live && ready) void changes.refresh(live);
  }, [s, s.id, ready, scope]);
  useEffect(() => (live ? changes.watch(live) : undefined), [s, s.id]);

  const shown = changes.shown(s).value;
  const result = shown?.scope === scope ? shown.result : null;
  const set: ChangeSet | null = result?.ok ? result.value : null;
  const files = set?.files ?? [];
  const opened = useRef<ReadonlySet<string>>(new Set());
  const first = useMemo(() => (opened.current = openAtFirst(files, opened.current)), [files]);
  const isOpen = (f: FileChange) => toggled(s).value.get(f.id) ?? first.has(f.id);
  const anyOpen = files.some(isOpen);
  const waiting = comments(s).value;
  const sending = useRef(false);
  const send = async () => {
    const all = comments(s).value;
    if (!live || all.length === 0 || sending.current) return;
    sending.current = true;
    // What cannot be sent is put into the composer.
    await svc('agent').send(live, reviewMessage(L('Замечания к изменениям:', 'Review comments on the changes:'), all), [], []).finally(() => { sending.current = false; });
    comments(s).value = comments(s).value.filter((c) => !all.includes(c));
    panelMax.value = false;
  };
  const review: Review = {
    add: (c) => { comments(s).value = [...comments(s).value, { ...c, id: ++seq }]; },
    remove: (id) => { comments(s).value = comments(s).value.filter((c) => c.id !== id); },
    write(path, line) {
      const there = drafts(s).value.find((d) => d.path === path && (line ? isSameLine(d.line, line) : !d.line));
      // Anew, so that its box mounts again and takes the focus.
      drafts(s).value = [...drafts(s).value.filter((d) => d !== there && d.text.trim()), { id: ++seq, path, line: line && { kind: line.kind, no: line.no, text: line.text }, text: there?.text ?? '', focus: true }];
    },
    drop: (draft) => { drafts(s).value = drafts(s).value.filter((d) => d !== draft); },
    send: () => void send(),
  };
  const act = live && actionsOf(live, scope);
  const writing = drafts(s).value;
  const lost = useMemo(() => (result ? waiting.filter((c) => !isInDiff(files, c)) : []), [waiting, result]);
  const lostDrafts = useMemo(() => (result ? writing.filter((d) => d.text && !isInDiff(files, d)) : []), [writing, result]);
  const whereIs = (c: Pick<ReviewComment, 'path' | 'line'>) => `${c.path}${c.line ? `:${c.line.no}` : ''} · ${L('нет в показанном диффе', 'not in the shown diff')}`;
  const clear = () => {
    if (waiting.length === 1) {
      comments(s).value = [];
      return;
    }
    confirmAsk.value = {
      title: L('Удалить комментарии?', 'Delete the comments?'),
      text: L(`${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')} ещё не отправлены агенту.`, `${waiting.length} comments were not sent to the agent yet.`),
      ok: L('Удалить', 'Delete'),
      run: async () => { comments(s).value = []; },
    };
  };

  const pick = (e: MouseEvent) => openMenu(e, L('Что показать', 'What to show'), CHANGE_SCOPES.map((v): MenuItem => {
    const t = scopeText(v);
    return { label: t.label, icon: IC.check, checked: v === scope, hint: t.hint, run: () => { changes.scope.value = v; } };
  }));
  const more = (e: MouseEvent) => {
    const revertable = files.filter((f) => f.checkpoint);
    const merged = files.filter((f) => f.status !== 'conflict');
    openMenu(e, L('Действия', 'Actions'), [
      { label: L('Обновить', 'Refresh'), icon: IC.refresh, disabled: !live, run: () => void (live && changes.refresh(live)) },
      { label: L('Переносить строки', 'Wrap lines'), icon: IC.check, checked: wrap.value, run: () => { wrap.value = !wrap.value; } },
      { label: L('Попросить ревью', 'Ask for a review'), icon: IC.search, disabled: !live, hint: '/code-review', run: () => {
        if (!s.draft.value.startsWith('/code-review')) s.draft.value = `/code-review ${s.draft.value}`;
        panelMax.value = false;
        composer.api?.focus();
      } },
      ...(act && files.length > 0 ? [
        ...(scope === 'unstaged' ? [
          { label: L('Всё в индекс', 'Stage all'), icon: IC.plus, divider: true, disabled: merged.length === 0, run: () => void act.apply('stage', merged) },
          { label: L('Сбросить всё…', 'Discard all…'), icon: IC.undo, danger: true, disabled: merged.length === 0, run: () => act.discard(merged) },
        ] : []),
        ...(scope === 'staged' ? [{ label: L('Убрать всё из индекса', 'Unstage all'), icon: IC.minus, divider: true, disabled: merged.length === 0, run: () => void act.apply('unstage', merged) }] : []),
        ...(revertable.length > 0 ? [{ label: L('Откатить всё…', 'Revert all…'), icon: IC.undo, danger: true, divider: true, run: () => act.revert(revertable) }] : []),
      ] : []),
    ]);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || waiting.length === 0) return;
    e.preventDefault();
    void send();
  };
  const totals = files.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 });
  const text = scopeText(scope);
  const label = scope === 'branch' && set?.base ? L(`Ветка от ${set.base}`, `Branch vs ${set.base}`) : text.label;
  const body = () => {
    if (!live) return html`<div class="p-empty">${L('Здесь будут изменения после первого сообщения.', 'Changes appear here after the first message.')}</div>`;
    if (!result) return html`<div class="p-empty">${!ready && s.loadError.value ? L('Правки агента видны, когда сессия открыта.', 'The agent\'s edits are listed once the session is open.') : L('Загружаю…', 'Loading…')}</div>`;
    if (!result.ok) return html`<${ErrorCard} error=${result.error} s=${live} />`;
    if (!result.value.available) return html`<div class="p-empty">${L('Папка этой сессии не в репозитории git. Правки агента видны в «Вся сессия».', 'The folder of this session is not in a git repository. The agent\'s edits are under "Session".')}</div>`;
    if (scope === 'branch' && !result.value.base) return html`<div class="p-empty">${L('Не с чем сравнить: нет основной ветки или её копии на origin.', 'Nothing to compare with: no default branch or its copy on origin.')}</div>`;
    if (files.length === 0) return html`<div class="p-empty">${text.empty}</div>`;
    return html`${files.map((f) => html`<${FileSection} key=${f.id} s=${live} f=${f} scope=${scope} open=${isOpen(f)} act=${act} review=${review} />`)}
      ${result.value.omitted > 0 && html`<div class="p-note">${L(`Не показано файлов: ${result.value.omitted}.`, `Files not shown: ${result.value.omitted}.`)}</div>`}`;
  };
  return html`<div class="chg" onKeyDown=${onKey}>
    ${live && html`<div class="chg-bar">
      <${PickButton} framed text=${label} aria-label=${`${L('Показано', 'Shown')}: ${label}`} onClick=${pick} />
      ${files.length > 0 && html`<span class="chg-sum">${filesText(files.length)}</span><${DiffStat} added=${totals.add} removed=${totals.del} />`}
      <span class="grow"></span>
      ${files.length > 1 && html`<${IconButton} small icon=${anyOpen ? IC.foldAll : IC.unfoldAll} label=${anyOpen ? L('Свернуть все файлы', 'Collapse all files') : L('Развернуть все файлы', 'Expand all files')} onClick=${() => { toggled(s).value = new Map(files.map((f) => [f.id, !anyOpen])); }} />`}
      <${IconButton} small icon=${IC.more} label=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${more} />
    </div>`}
    ${body()}
    ${waiting.length + lostDrafts.length > 0 && html`<div class="chg-send">
      ${lost.length + lostDrafts.length > 0 && html`<div class="chg-lost">
      ${lost.map((c) => html`<${CommentCard} key=${c.id} c=${c} where=${whereIs(c)} onRemove=${() => review.remove(c.id)} />`)}
      ${lostDrafts.map((d) => html`<${CommentBox} key=${d.id} draft=${d} where=${whereIs(d)} review=${review} />`)}</div>`}
      ${waiting.length > 0 && html`<div class="row"><${Button} small kind="primary" icon=${IC.up} data-tip=${`${MOD}Enter`} onClick=${() => void send()}>${L(`Отправить ${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')}`, `Send ${waiting.length} ${waiting.length === 1 ? 'comment' : 'comments'}`)}<//>
        <${Button} kind="quiet" onClick=${clear}>${L('Удалить', 'Delete')}<//></div>`}
    </div>`}
  </div>`;
}
