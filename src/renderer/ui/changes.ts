import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChangeRefs, FileChange } from '../../shared/changes.ts';
import type { NumberedLine } from '../../shared/diff.ts';
import { call } from '../bridge.ts';
import { svc, viewState } from '../ctx.ts';
import { L, ruCount } from '../i18n.ts';
import { baseName, parentOf } from '../logic/completer.ts';
import { isInDiff, isSameLine, openAtFirst, refOf, reviewMessage, type ChangeTarget, type LineRef, type ReviewComment } from '../logic/review.ts';
import { store } from '../store.ts';
import { isLive, type LiveView, type ViewProps } from '../types.ts';
import { FileDiff } from './diff.ts';
import { DiffStat, ErrorCard } from './items.ts';
import { Button, I, IC, IconButton, type MenuItem, openMenu, PickButton, SearchList, useAutoGrow } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { composer, copyOrToast, MOD, panelMax, persist, toast } from './state.ts';

const wrap = signal<boolean>(store.get('nc.changesWrap', true));
persist(wrap, 'nc.changesWrap');

/** Files the user opened (true) or closed (false) themself, by id. */
const toggled = viewState(() => signal<ReadonlyMap<string, boolean>>(new Map()));

/** A comment being written; its text outlives the box, which goes away with the panel, another diff or a closed file. */
interface Draft extends ReviewComment { focus: boolean }
const drafts = viewState(() => signal<Draft[]>([]));
/** Comments that were not sent yet. */
const comments = viewState(() => signal<ReviewComment[]>([]));
let seq = 0;

const short = (sha: string): string => sha.slice(0, 7);

const NOTES: Record<NonNullable<FileChange['note']>, () => string> = {
  binary: () => L('Для этого файла нет текстового диффа.', 'There is no text diff for this file.'),
  'too-large': () => L('Файл слишком большой для диффа.', 'The file is too large for a diff.'),
  'no-snapshot': () => L('Прежнее содержимое не сохранено: нет диффа и отката.', 'The old content was not stored: no diff and no revert.'),
  unreadable: () => L('Файл не удалось прочитать.', 'The file could not be read.'),
};

const STATUS: Record<FileChange['status'], () => string> = {
  added: () => L('Новый файл', 'New file'),
  modified: () => L('Изменён', 'Modified'),
  deleted: () => L('Удалён', 'Deleted'),
  renamed: () => L('Переименован', 'Renamed'),
};

const filesText = (n: number): string => L(ruCount(n, 'файл', 'файла', 'файлов'), `${n} ${n === 1 ? 'file' : 'files'}`);

/** Puts files back to what they were before the agent's first edit, after asking. */
function revert(s: LiveView, files: FileChange[]): void {
  const added = files.filter((f) => f.status === 'added').length;
  const deleted = added === 0 ? '' : files.length === 1 ? L(' Это новый файл, он будет удалён.', ' This file is new and will be deleted.') : L(` Новых файлов, которые будут удалены: ${added}.`, ` New files that will be deleted: ${added}.`);
  const run = async (some: FileChange[], force: boolean): Promise<void> => {
    const r = await call('checkpoints.revert', { sessionId: s.id, checkpointIds: some.map((f) => f.checkpoint!), ...(force ? { force: true } : {}) });
    await svc('changes').refresh(s);
    // The pressed button is gone with its file.
    requestAnimationFrame(() => { if (document.activeElement === document.body) document.querySelector<HTMLElement>('.chg-bar button')?.focus(); });
    if (!r.ok) {
      toast(r.error.code === 'busy' ? L('Агент работает: откатить правки можно после конца хода.', 'The agent is working: revert once the turn ends.') : r.error);
      return;
    }
    const conflicts = some.filter((f) => r.value.conflicts.includes(f.checkpoint!));
    if (conflicts.length === 0) return;
    confirmAsk.value = {
      title: L('Откатить всё равно?', 'Revert anyway?'),
      text: `${conflicts.map((f) => f.path).join(', ')}: ${L('после правки агента содержимое изменилось. Откат сотрёт и эти изменения.', 'changed after the agent\'s edit. Reverting erases those changes too.')}`,
      ok: L('Откатить', 'Revert'),
      run: () => run(conflicts, true),
    };
  };
  confirmAsk.value = {
    title: L('Откатить правки агента?', 'Revert the agent\'s edits?'),
    text: `${files.length === 1 ? files[0]!.path : filesText(files.length)}: ${L('всё вернётся к состоянию до первой правки в этой сессии.', 'back to the state before the first edit of this session.')}${deleted}`,
    ok: L('Откатить', 'Revert'),
    run: () => run(files, false),
  };
}

interface Review {
  /** Opens a box for a comment, or goes to the one already open there. */
  write(path: string, line: LineRef | null): void;
  drop(draft: Draft): void;
  add(c: Omit<ReviewComment, 'id'>): void;
  remove(id: number): void;
  send(): void;
}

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
    review.add({ path: draft.path, line: draft.line, commit: draft.commit, text: text.trim() });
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
  (el?.closest('.df-l')?.querySelector<HTMLElement>('.df-n') ?? el?.closest('.chg-f')?.querySelector<HTMLElement>('.chg-open') ?? el?.closest('.chg')?.querySelector<HTMLElement>('.chg-bar button'))?.focus();
}

function CommentCard({ c, where, onRemove }: { c: ReviewComment; where?: string; onRemove: () => void }): VNode {
  return html`<div class="chg-cm"><${I} d=${IC.chat} /><div class="chg-cm-t">${where && html`<div class="p-note">${where}</div>`}${c.text}</div>
    <${IconButton} small icon=${IC.x} label=${L('Удалить комментарий', 'Delete the comment')} onClick=${(e: MouseEvent) => { leave(e.currentTarget as Element); onRemove(); }} /></div>`;
}

function mention(s: LiveView, path: string): void {
  // A path with spaces is a mention only when it was picked (service `attachments`).
  svc('attachments').pick(s, path);
  panelMax.value = false;
  composer.api?.insert(`@${path} `);
}

function FileSection({ s, f, target, commit, open, review }: { s: LiveView; f: FileChange; target: ChangeTarget; commit: string | null; open: boolean; review: Review }): VNode {
  const section = useRef<HTMLElement>(null);
  const mine = comments(s).value.filter((c) => c.path === f.path && c.commit === commit);
  const writing = drafts(s).value.filter((d) => d.path === f.path && d.commit === commit);
  const toggle = () => {
    toggled(s).value = new Map(toggled(s).value).set(f.id, !open);
    // A header stuck over a long diff would otherwise leave the user in another file.
    if (open) requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'nearest' }));
  };
  // What a commit holds may be gone from the disk.
  const onDisk = target.scope !== 'commit' && f.status !== 'deleted';
  const reveal = async () => {
    const r = await call('changes.reveal', { sessionId: s.id, file: f.file });
    if (!r.ok) toast(r.error);
  };
  const loadText = async () => {
    const ref = refOf(target);
    const r = await call('changes.text', { sessionId: s.id, scope: target.scope, id: f.id, ...(ref === undefined ? {} : { ref }) });
    return r.ok ? r.value : null;
  };
  const menu = (e: MouseEvent) => openMenu(e, f.path, [
    { label: L('Комментарий к файлу', 'Comment on the file'), icon: IC.chat, run: () => {
      if (!open) toggle();
      review.write(f.path, null);
    } },
    ...(onDisk && !f.path.startsWith('../') && f.path !== f.file ? [{ label: L('Упомянуть в сообщении', 'Mention in the message'), icon: IC.file, run: () => mention(s, f.path) }] : []),
    { label: L('Копировать путь', 'Copy path'), icon: IC.copy, divider: true, run: () => void copyOrToast(f.path) },
    { label: L('Копировать полный путь', 'Copy full path'), icon: IC.copy, run: () => void copyOrToast(f.file) },
    ...(onDisk ? [{ label: L('Показать в папке', 'Show in folder'), icon: IC.folder, run: () => void reveal() }] : []),
  ]);
  const notes = (on: (line: LineRef | null) => boolean) => [
    ...mine.filter((c) => on(c.line)).map((c) => html`<${CommentCard} key=${c.id} c=${c} onRemove=${() => review.remove(c.id)} />`),
    ...writing.filter((d) => on(d.line)).map((d) => html`<${CommentBox} key=${d.id} draft=${d} review=${review} />`),
  ];
  const noted = [...mine, ...writing].map((c) => c.id).join();
  const below = (line: NumberedLine) => {
    const here = noted ? notes((at) => isSameLine(at, line)) : [];
    return here.length > 0 ? here : null;
  };
  return html`<section class="chg-f" aria-label=${f.path} ref=${section}>
    <div class="chg-h" onContextMenu=${menu}>
      <button class="chg-open" aria-expanded=${open} data-tip=${`${STATUS[f.status]()}\n${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}`} onClick=${toggle}>
        <${I} d=${open ? IC.chevDown : IC.chev} />
        <span class=${`chg-name ${f.status}`}>${baseName(f.path)}</span><span class="chg-dir">${parentOf(f.path)}</span>
        ${(mine.length > 0 || writing.some((d) => d.text)) && html`<${I} d=${IC.chat} />`}
        <${DiffStat} added=${f.add} removed=${f.del} />
      </button>
      ${f.checkpoint && html`<${IconButton} small icon=${IC.undo} label=${L('Откатить файл', 'Revert the file')} onClick=${() => revert(s, [f])} />`}
      <${IconButton} small icon=${IC.more} label=${L('Ещё', 'More')} aria-haspopup="menu" onClick=${menu} />
    </div>
    ${open && html`<div class=${`chg-b${wrap.value ? ' wrap' : ''}`}>
      ${notes((at) => at === null)}
      ${f.hunks.length === 0 && html`<div class="p-note chg-note">${f.note ? NOTES[f.note]() : f.status === 'renamed' ? `${f.oldPath} → ${f.path}` : L('Содержимое не изменилось: пустой файл или другие права.', 'No content changed: an empty file or other permissions.')}</div>`}
      <${FileDiff} f=${f} below=${below} noted=${noted} onComment=${(line: NumberedLine) => review.write(f.path, line)} loadText=${loadText} />
    </div>`}
  </section>`;
}

/** Loads the branches or commits to choose from as it opens beside the menu. */
function RefList({ s, base, what, current, onPick }: { s: LiveView; base: string | undefined; what: 'branches' | 'commits'; current: string | null; onPick: (key: string, refs: ChangeRefs) => void }): VNode {
  const [refs, setRefs] = useState<ChangeRefs | null>(null);
  useEffect(() => {
    let live = true;
    void call('changes.refs', { sessionId: s.id, ...(base === undefined ? {} : { base }) }).then((r) => {
      if (live) setRefs(r.ok && r.value ? r.value : { branches: [], base: null, commits: [] });
    });
    return () => { live = false; };
  }, []);
  const items = useMemo(() => refs && (what === 'branches'
    ? refs.branches.map((b) => ({ key: b.ref, label: b.name, hint: b.ref === refs.base?.ref ? L('по умолчанию', 'default') : '' }))
    : refs.commits.map((c) => ({ key: c.sha, label: c.subject || short(c.sha), hint: short(c.sha), mono: true, section: c.own ? L('В этой ветке', 'On this branch') : L('Раньше', 'Earlier') }))), [refs]);
  return html`<${SearchList} label=${what === 'branches' ? L('Поиск веток', 'Search branches') : L('Поиск коммитов', 'Search commits')} items=${items} current=${current ?? refs?.base?.ref ?? null}
    empty=${what === 'branches' ? L('Веток нет', 'No branches') : L('Коммитов нет', 'No commits')} onPick=${(key: string) => onPick(key, refs!)} />`;
}

export function ChangesPanel({ s }: ViewProps): VNode {
  const changes = svc('changes');
  const target = changes.target(s).value;
  const live = isLive(s) ? s : null;
  const key = JSON.stringify(target);
  useEffect(() => { if (live) void changes.refresh(live); }, [s, s.id, key]);
  useEffect(() => (live ? changes.watch(live) : undefined), [s, s.id]);

  const last = changes.shown(s).value;
  const shown = last && JSON.stringify(last.target) === key ? last : null;
  const set = shown?.result.ok ? shown.result.value : null;
  const files = set?.files ?? [];
  const commit = target.scope === 'commit' ? target.sha : null;
  /** What the branch was last compared with. */
  const against = useRef('');
  if (target.scope === 'branch' && set) against.current = set.base?.name ?? '';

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
      const there = drafts(s).value.find((d) => d.path === path && d.commit === commit && (line ? isSameLine(d.line, line) : !d.line));
      // Anew, so that its box mounts again and takes the focus.
      drafts(s).value = [...drafts(s).value.filter((d) => d !== there && d.text.trim()), { id: ++seq, path, line: line && { kind: line.kind, no: line.no, text: line.text }, commit, text: there?.text ?? '', focus: true }];
    },
    drop: (draft) => { drafts(s).value = drafts(s).value.filter((d) => d !== draft); },
    send: () => void send(),
  };
  const writing = drafts(s).value;
  const lost = useMemo(() => (shown ? waiting.filter((c) => !isInDiff(files, commit, c)) : []), [waiting, shown]);
  const lostDrafts = useMemo(() => (shown ? writing.filter((d) => d.text && !isInDiff(files, commit, d)) : []), [writing, shown]);
  const whereIs = (c: ReviewComment) => `${c.path}${c.line ? `:${c.line.no}` : ''}${c.commit ? ` @ ${short(c.commit)}` : ''}`;
  const clear = () => {
    const run = async () => { comments(s).value = []; };
    if (waiting.length === 1) return void run();
    confirmAsk.value = {
      title: L('Удалить комментарии?', 'Delete the comments?'),
      text: L(`${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')} ещё не отправлены агенту.`, `${waiting.length} comments were not sent to the agent yet.`),
      ok: L('Удалить', 'Delete'),
      run,
    };
  };

  const go = (t: ChangeTarget) => { changes.target(s).value = t; };
  const base = target.scope === 'branch' ? target.base : null;
  const pick = (e: MouseEvent) => openMenu(e, L('Что показать', 'What to show'), [
    { label: L('Все изменения', 'All changes'), icon: IC.check, checked: target.scope === 'branch', hint: against.current && L(`по сравнению с ${against.current}`, `compared with ${against.current}`), run: () => go({ scope: 'branch', base }) },
    { label: L('Незафиксированные', 'Uncommitted'), icon: IC.check, checked: target.scope === 'uncommitted', run: () => go({ scope: 'uncommitted' }) },
    { label: L('Сравнить с', 'Compare with'), icon: IC.branch, hint: against.current, divider: true, side: (close) => html`<${RefList} s=${live} what="branches" current=${base?.ref ?? null} onPick=${(ref: string, refs: ChangeRefs) => {
      close();
      go({ scope: 'branch', base: refs.branches.find((b) => b.ref === ref)! });
    }} />` },
    { label: L('Коммиты', 'Commits'), icon: IC.commit, hint: commit ? short(commit) : '', side: (close) => html`<${RefList} s=${live} what="commits" base=${base?.ref} current=${commit ?? ''} onPick=${(sha: string) => {
      close();
      go({ scope: 'commit', sha });
    }} />` },
    { label: L('Правки агента', 'Agent\'s edits'), icon: IC.check, checked: target.scope === 'session', divider: true, run: () => go({ scope: 'session' }) },
  ]);
  const revertable = files.filter((f) => f.checkpoint);
  const more = (e: MouseEvent) => openMenu(e, L('Действия', 'Actions'), [
    { label: L('Обновить', 'Refresh'), icon: IC.refresh, run: () => void (live && changes.refresh(live)) },
    { label: L('Переносить строки', 'Wrap lines'), icon: IC.check, checked: wrap.value, run: () => { wrap.value = !wrap.value; } },
    { label: L('Попросить ревью', 'Ask for a review'), icon: IC.search, hint: '/code-review', run: () => {
      if (!s.draft.value.startsWith('/code-review')) s.draft.value = `/code-review ${s.draft.value}`;
      panelMax.value = false;
      composer.api?.focus();
    } },
    ...(live && revertable.length > 0 ? [{ label: L('Откатить всё…', 'Revert all…'), icon: IC.undo, danger: true, divider: true, run: () => revert(live, revertable) } satisfies MenuItem] : []),
  ]);
  const root = useRef<HTMLDivElement>(null);
  /** To the next or previous run of changed lines, under the panel's bar and the file's header. */
  const jump = (dir: 1 | -1) => {
    const scroller = root.current?.parentElement;
    const starts = [...(root.current?.querySelectorAll<HTMLElement>('.df-first') ?? [])];
    if (!scroller) return;
    const line = scroller.getBoundingClientRect().top + JUMP_TOP;
    const off = starts.map((el) => el.getBoundingClientRect().top - line);
    const at = dir === 1 ? off.findIndex((y) => y > 1) : off.findLastIndex((y) => y < -1);
    if (at >= 0) scroller.scrollBy({ top: off[at]! });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || waiting.length === 0) return;
    e.preventDefault();
    void send();
  };
  const totals = files.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 });
  const label = target.scope === 'commit' ? `${short(target.sha)} ${set?.commit?.subject ?? ''}` : target.scope === 'uncommitted' ? L('Незафиксированные', 'Uncommitted')
    : target.scope === 'session' ? L('Правки агента', 'Agent\'s edits') : base ? L(`Сравнение с ${base.name}`, `Compared with ${base.name}`) : L('Все изменения', 'All changes');
  const body = () => {
    if (!live) return html`<div class="p-empty">${L('Здесь будут изменения после первого сообщения.', 'Changes appear here after the first message.')}</div>`;
    if (!shown) return html`<div class="p-empty">${L('Загружаю…', 'Loading…')}</div>`;
    if (!shown.result.ok) return html`<${ErrorCard} error=${shown.result.error} s=${live} />`;
    if (commit && !set?.commit) return html`<div class="p-empty">${L('Этого коммита больше нет.', 'This commit is gone.')}</div>`;
    if (base && shown.git && !set?.base) return html`<div class="p-empty">${L(`У этой ветки нет общих коммитов с ${base.name}.`, `This branch has no commits in common with ${base.name}.`)}</div>`;
    if (files.length === 0) return html`<div class="p-empty">${shown.git && target.scope !== 'session' ? L('Изменений нет.', 'No changes.') : L('Агент ещё ничего не изменил.', 'The agent has changed nothing yet.')}</div>`;
    return html`${files.map((f) => html`<${FileSection} key=${f.id} s=${live} f=${f} target=${shown.git ? target : SESSION} commit=${commit} open=${isOpen(f)} review=${review} />`)}
      ${set!.omitted > 0 && html`<div class="p-note">${L(`Не показано файлов: ${set!.omitted}.`, `Files not shown: ${set!.omitted}.`)}</div>`}`;
  };
  return html`<div class="chg" ref=${root} onKeyDown=${onKey}>
    ${live && html`<div class="chg-bar">
      ${shown?.git === false ? html`<span class="chg-only">${L('Правки агента', 'Agent\'s edits')}</span>` : html`<${PickButton} framed text=${label} data-tip=${target.scope === 'commit' ? label : undefined} aria-label=${`${L('Показано', 'Shown')}: ${label}`} onClick=${pick} />`}
      <${DiffStat} added=${totals.add} removed=${totals.del} />
      <span class="grow"></span>
      ${files.length > 0 && html`<${IconButton} small icon=${IC.up} label=${L('Предыдущее изменение', 'Previous change')} onClick=${() => jump(-1)} />
        <${IconButton} small icon=${IC.down} label=${L('Следующее изменение', 'Next change')} onClick=${() => jump(1)} />`}
      ${files.length > 1 && html`<${IconButton} small icon=${anyOpen ? IC.foldAll : IC.unfoldAll} label=${anyOpen ? L('Свернуть все файлы', 'Collapse all files') : L('Развернуть все файлы', 'Expand all files')} onClick=${() => { toggled(s).value = new Map(files.map((f) => [f.id, !anyOpen])); }} />`}
      <${IconButton} small icon=${IC.more} label=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${more} />
    </div>`}
    ${body()}
    ${waiting.length + lostDrafts.length > 0 && html`<div class="chg-send">
      ${lost.length + lostDrafts.length > 0 && html`<div class="chg-lost"><div class="p-note">${L('Не в показанном диффе:', 'Not in the shown diff:')}</div>
        ${lost.map((c) => html`<${CommentCard} key=${c.id} c=${c} where=${whereIs(c)} onRemove=${() => review.remove(c.id)} />`)}
        ${lostDrafts.map((d) => html`<${CommentBox} key=${d.id} draft=${d} where=${whereIs(d)} review=${review} />`)}</div>`}
      ${waiting.length > 0 && html`<div class="row"><${Button} small kind="primary" icon=${IC.up} data-tip=${`${MOD}Enter`} onClick=${() => void send()}>${L(`Отправить ${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')}`, `Send ${waiting.length} ${waiting.length === 1 ? 'comment' : 'comments'}`)}<//>
        <${Button} kind="quiet" onClick=${clear}>${L('Удалить', 'Delete')}<//></div>`}
    </div>`}
  </div>`;
}

const SESSION: ChangeTarget = { scope: 'session' };
/** Height of the bar and a file's header, and a line of context. */
const JUMP_TOP = 104;
