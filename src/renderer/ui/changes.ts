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
import { isInDiff, isSameChange, isSameLine, openAtFirst, refOf, reviewMessage, runStarts, type ChangeTarget, type LineRef, type ReviewComment } from '../logic/review.ts';
import { store } from '../store.ts';
import { isLive, type LiveView, type ViewProps } from '../types.ts';
import { CommentBox, CommentCard, comments, drafts, writeComment } from './changes-comments.ts';
import { FindBar, finding, toggleFind } from './changes-find.ts';
import { DrawnLines, drawnFiles, FileDiff } from './diff.ts';
import { DiffStat, ErrorCard } from './items.ts';
import { Button, I, IC, IconButton, type MenuItem, openMenu, PickButton, SearchList } from './kit/index.ts';
import { confirmAsk } from './modals.ts';
import { closePanel, comboLabel, composer, copyOrToast, coversChat, MOD, panelMax, persist, toast } from './state.ts';

const wrap = signal<boolean>(store.get('nc.changesWrap', true));
persist(wrap, 'nc.changesWrap');

/** Files the user opened (true) or closed (false) themself, by id. */
const toggled = viewState(() => signal<ReadonlyMap<string, boolean>>(new Map()));

/** The changes the user marked as viewed. A file that changes again is not among them any more. */
const viewed = viewState(() => signal<readonly FileChange[]>([]));

const short = (sha: string): string => sha.slice(0, 7);

const NOTES: Record<NonNullable<FileChange['note']>, () => string> = {
  binary: () => L('Для этого файла нет текстового диффа.', 'There is no text diff for this file.'),
  'too-large': () => L('Файл слишком большой для диффа.', 'The file is too large for a diff.'),
  'no-snapshot': () => L('Прежнее содержимое не сохранено: нет диффа и отката.', 'The old content was not stored: no diff and no revert.'),
  repository: () => L('Папка со своим git-репозиторием: её изменения видны только в нём.', 'A folder with a git repository of its own: its changes are seen only there.'),
  unreadable: () => L('Файл не удалось прочитать.', 'The file could not be read.'),
};

const STATUS: Record<FileChange['status'], () => string> = {
  added: () => L('Новый файл', 'New file'),
  modified: () => L('Изменён', 'Modified'),
  deleted: () => L('Удалён', 'Deleted'),
  renamed: () => L('Переименован', 'Renamed'),
};

const SCOPE = {
  branch: () => L('Все изменения', 'All changes'),
  uncommitted: () => L('Незафиксированные изменения', 'Uncommitted changes'),
  session: () => L('Правки агента', 'Agent\'s edits'),
};

const filesText = (n: number): string => L(ruCount(n, 'файл', 'файла', 'файлов'), `${n} ${n === 1 ? 'file' : 'files'}`);

/** The pressed button is gone with what it was for. */
function toBar(): void {
  requestAnimationFrame(() => { if (document.activeElement === document.body) document.querySelector<HTMLElement>('.chg-bar button')?.focus(); });
}

/** Puts files back to what they were before the agent's first edit, after asking. */
function revert(s: LiveView, files: FileChange[]): void {
  const added = files.filter((f) => f.status === 'added').length;
  const deleted = added === 0 ? '' : files.length === 1 ? L(' Это новый файл, он будет удалён.', ' This file is new and will be deleted.') : L(` Новых файлов, которые будут удалены: ${added}.`, ` New files that will be deleted: ${added}.`);
  const run = async (some: FileChange[], force: boolean): Promise<void> => {
    const r = await call('checkpoints.revert', { sessionId: s.id, checkpointIds: some.map((f) => f.checkpoint!), force });
    await svc('changes').refresh(s);
    toBar();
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

function mention(s: LiveView, path: string): void {
  // A path with spaces is a mention only when it was picked (service `attachments`).
  svc('attachments').pick(s, path);
  panelMax.value = false;
  composer.api?.insert(`@${path} `);
}

function FileSection({ s, f, drawn, target, commit, open, seen, onSend }: { s: LiveView; f: FileChange; drawn: FileChange; target: ChangeTarget; commit: string | null; open: boolean; seen: boolean; onSend: () => void }): VNode {
  const section = useRef<HTMLElement>(null);
  const mine = comments(s).value.filter((c) => c.path === f.path && c.commit === commit);
  const writing = drafts(s).value.filter((d) => d.path === f.path && d.commit === commit);
  // A header stuck over a long diff would otherwise leave the user in another file.
  const stay = () => { if (open) requestAnimationFrame(() => section.current?.scrollIntoView({ block: 'nearest' })); };
  const toggle = () => {
    toggled(s).value = new Map(toggled(s).value).set(f.id, !open);
    stay();
  };
  /** A viewed file closes, until it changes or the mark is taken off. */
  const mark = () => {
    const others = viewed(s).value.filter((v) => !isSameChange(v, f));
    viewed(s).value = seen ? others : [...others, f];
    const own = new Map(toggled(s).value);
    own.delete(f.id);
    toggled(s).value = own;
    stay();
  };
  // What a commit holds may be gone from the disk.
  const onDisk = target.scope !== 'commit' && f.status !== 'deleted';
  const reveal = async () => {
    const r = await call('changes.reveal', { sessionId: s.id, file: f.file });
    if (!r.ok) toast(r.error);
  };
  const openFile = async () => {
    const r = await call('changes.open', { sessionId: s.id, file: f.file });
    if (!r.ok) toast(r.error);
  };
  const loadText = async () => {
    const ref = refOf(target);
    const r = await call('changes.text', { sessionId: s.id, scope: target.scope, id: f.id, ...(ref === undefined ? {} : { ref }) });
    return r.ok ? r.value : null;
  };
  const onStale = () => {
    toast(L('Файл изменился: обновляю дифф.', 'The file has changed: updating the diff.'));
    void svc('changes').refresh(s);
  };
  const menu = (e: MouseEvent) => openMenu(e, f.path, [
    { label: L('Комментарий к файлу', 'Comment on the file'), icon: IC.chat, run: () => {
      if (!open) toggle();
      writeComment(s, f.path, null, commit);
    } },
    ...(onDisk && !f.path.startsWith('../') && f.path !== f.file ? [{ label: L('Упомянуть в сообщении', 'Mention in the message'), icon: IC.file, run: () => mention(s, f.path) }] : []),
    { label: L('Копировать путь', 'Copy path'), icon: IC.copy, divider: true, run: () => void copyOrToast(f.path) },
    { label: L('Копировать полный путь', 'Copy full path'), icon: IC.copy, run: () => void copyOrToast(f.file) },
    ...(onDisk ? [{ label: L('Показать в папке', 'Show in folder'), icon: IC.folder, run: () => void reveal() }] : []),
  ]);
  const notes = (on: (line: LineRef | null) => boolean) => [
    ...mine.filter((c) => on(c.line)).map((c) => html`<${CommentCard} key=${c.id} s=${s} c=${c} />`),
    ...writing.filter((d) => on(d.line)).map((d) => html`<${CommentBox} key=${d.id} s=${s} draft=${d} onSend=${onSend} />`),
  ];
  const noted = [...mine, ...writing].map((c) => c.id).join();
  const below = (line: NumberedLine) => {
    const here = noted ? notes((at) => isSameLine(at, line)) : [];
    return here.length > 0 ? here : null;
  };
  return html`<section class="chg-f" aria-label=${f.path} data-id=${f.id} ref=${section}>
    <div class="chg-h" onContextMenu=${menu}>
      <button class="chg-open" aria-expanded=${open} data-tip=${`${STATUS[f.status]()}\n${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}`} onClick=${toggle}>
        <${I} d=${open ? IC.chevDown : IC.chev} />
        <span class=${`chg-name ${f.status}`}>${baseName(f.path)}</span><span class="chg-dir">${parentOf(f.path)}</span>
        ${(mine.length > 0 || writing.some((d) => d.text)) && html`<${I} d=${IC.chat} />`}
        <${DiffStat} added=${f.add} removed=${f.del} />
      </button>
      ${f.checkpoint && html`<${IconButton} small icon=${IC.undo} label=${L('Откатить файл', 'Revert the file')} onClick=${() => revert(s, [f])} />`}
      <${IconButton} small cls="chg-seen" icon=${seen ? IC.circleCheck : IC.circle} label=${L('Просмотрено', 'Viewed')} aria-pressed=${seen} onClick=${mark} />
      ${onDisk && f.note !== 'repository' && html`<${IconButton} small icon=${IC.open} label=${L('Открыть в редакторе', 'Open in the editor')} onClick=${() => void openFile()} />`}
      <${IconButton} small icon=${IC.more} label=${L('Ещё', 'More')} aria-haspopup="menu" onClick=${menu} />
    </div>
    ${open && html`<div class=${`chg-b${wrap.value ? ' wrap' : ''}`}>
      ${notes((at) => at === null)}
      ${f.hunks.length === 0 && html`<div class="p-note chg-note">${f.note ? NOTES[f.note]() : f.status === 'renamed' ? `${f.oldPath} → ${f.path}` : L('Содержимое не изменилось: пустой файл или другие права.', 'No content changed: an empty file or other permissions.')}</div>`}
      <${FileDiff} s=${s} f=${f} drawn=${drawn} below=${below} noted=${noted} onComment=${(line: NumberedLine) => writeComment(s, f.path, line, commit)} loadText=${loadText} onStale=${onStale} />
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
  const files = useMemo(() => set?.files ?? [], [set]);
  const drawn = drawnFiles(s, files);
  /** The folder is in no repository: the agent's edits stand in for the rest. */
  const noGit = set !== null && set.scope !== target.scope;
  const commit = target.scope === 'commit' ? target.sha : null;
  const base = target.scope === 'branch' ? target.base : null;
  const known = changes.defaultBase(s).value;

  const opened = useRef<ReadonlySet<string>>(new Set());
  const first = useMemo(() => (opened.current = openAtFirst(files, opened.current)), [files]);
  const marked = viewed(s).value;
  const seen = useMemo(() => new Set(files.filter((f) => marked.some((v) => isSameChange(v, f)))), [files, marked]);
  const isOpen = (f: FileChange) => toggled(s).value.get(f.id) ?? (first.has(f.id) && !seen.has(f));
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
    // Over the chat it would hide the message that was sent.
    if (coversChat()) closePanel();
  };
  const writing = drafts(s).value;
  const lost = shown ? waiting.filter((c) => !isInDiff(drawn, commit, c)) : [];
  const lostDrafts = shown ? writing.filter((d) => d.text && !isInDiff(drawn, commit, d)) : [];
  const whereIs = (c: ReviewComment) => `${c.path}${c.line ? `:${c.line.no}` : ''}${c.line?.kind === 'del' ? L(' (удалённая строка)', ' (deleted line)') : ''}${c.commit ? ` @ ${short(c.commit)}` : ''}`;
  const clear = () => {
    const run = async () => {
      comments(s).value = [];
      toBar();
    };
    if (waiting.length === 1) return void run();
    confirmAsk.value = {
      title: L('Удалить комментарии?', 'Delete the comments?'),
      text: L(`${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')} ещё не отправлены агенту.`, `${waiting.length} comments were not sent to the agent yet.`),
      ok: L('Удалить', 'Delete'),
      run,
    };
  };

  const go = (t: ChangeTarget) => { changes.target(s).value = t; };
  const pick = (e: MouseEvent) => openMenu(e, L('Что показать', 'What to show'), [
    { label: SCOPE.branch(), icon: IC.check, checked: target.scope === 'branch' && !base, hint: known && L(`по сравнению с ${known}`, `compared with ${known}`), run: () => go({ scope: 'branch', base: null }) },
    { label: SCOPE.uncommitted(), icon: IC.check, checked: target.scope === 'uncommitted', run: () => go({ scope: 'uncommitted' }) },
    { label: L('Сравнить с', 'Compare with'), icon: IC.branch, hint: base?.name ?? known, divider: true, side: (close) => html`<${RefList} s=${live} what="branches" current=${base?.ref ?? null} onPick=${(ref: string, refs: ChangeRefs) => {
      close();
      go({ scope: 'branch', base: ref === refs.base?.ref ? null : refs.branches.find((b) => b.ref === ref)! });
    }} />` },
    { label: L('Коммиты', 'Commits'), icon: IC.commit, hint: commit ? short(commit) : '', side: (close) => html`<${RefList} s=${live} what="commits" base=${base?.ref} current=${commit ?? ''} onPick=${(sha: string) => {
      close();
      go({ scope: 'commit', sha });
    }} />` },
    { label: SCOPE.session(), icon: IC.check, checked: target.scope === 'session', divider: true, run: () => go({ scope: 'session' }) },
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
  /** Every run of changed lines, also in closed files but not in viewed ones. */
  const stops = useMemo(() => files.filter((f) => !seen.has(f)).flatMap((file) => runStarts(file).map((line) => ({ file, line }))), [files, seen]);
  /** What a sticky bar or header hides is not in view. */
  const view = (section: HTMLElement | undefined) => {
    const box = root.current!.parentElement!.getBoundingClientRect();
    const top = (root.current!.querySelector('.chg-top')?.getBoundingClientRect().bottom ?? box.top) + (section?.querySelector<HTMLElement>('.chg-h')?.offsetHeight ?? 0);
    return { top, bottom: root.current!.querySelector('.chg-send')?.getBoundingClientRect().top ?? box.bottom };
  };
  /** Opens a file and, once it is drawn, hands over its lines. */
  const withOpen = (file: FileChange, then: (lines: DrawnLines, scroller: HTMLElement) => void) => {
    if (!isOpen(file)) toggled(s).value = new Map(toggled(s).value).set(file.id, true);
    requestAnimationFrame(() => { if (root.current?.parentElement) then(new DrawnLines(root.current), root.current.parentElement); });
  };
  /** The run gone to last; it counts while the user has not scrolled away from it. */
  const at = useRef({ i: -1, top: 0 });
  const jump = (dir: 1 | -1) => {
    const scroller = root.current?.parentElement;
    if (!scroller) return;
    const lines = new DrawnLines(root.current!);
    const nearest = () => {
      if (dir === 1 && scroller.scrollTop === 0) return 0;
      const i = stops.findIndex(({ file, line }) => {
        const section = lines.section(file);
        return ((lines.row(file, line) ?? section)?.getBoundingClientRect().top ?? 0) >= view(section).top;
      });
      // Past the last one it is still the last one.
      return dir === 1 && i >= 0 ? i : (i < 0 ? stops.length : i) - 1;
    };
    const stayed = at.current.i >= 0 && Math.abs(scroller.scrollTop - at.current.top) < 2;
    const i = Math.min(Math.max(stayed ? at.current.i + dir : nearest(), 0), stops.length - 1);
    const { file, line } = stops[i]!;
    withOpen(file, (drawnLines) => {
      const el = drawnLines.row(file, line);
      if (!el) return;
      // With a line of context above it.
      scroller.scrollBy({ top: el.getBoundingClientRect().top - view(drawnLines.section(file)).top - el.offsetHeight });
      at.current = { i, top: scroller.scrollTop };
      // The last ones cannot come up that far: this shows which one it is.
      el.animate([{ boxShadow: 'inset 0 0 0 2px var(--accent-ink)' }, { boxShadow: 'inset 0 0 0 2px transparent' }], { duration: 900, easing: 'ease-in' });
    });
  };
  const searchButton = useRef<HTMLButtonElement>(null);
  const closeFind = () => {
    toggleFind(s, false);
    searchButton.current?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || waiting.length === 0) return;
    e.preventDefault();
    void send();
  };
  const totals = files.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 });
  const label = target.scope === 'commit' ? `${short(target.sha)} ${set?.commit?.subject ?? ''}` : base ? L(`Сравнение с ${base.name}`, `Compared with ${base.name}`) : SCOPE[target.scope]();
  const body = () => {
    if (!live) return html`<div class="p-empty">${L('Здесь будут изменения после первого сообщения.', 'Changes appear here after the first message.')}</div>`;
    if (!shown) return html`<div class="p-empty">${L('Загружаю…', 'Loading…')}</div>`;
    if (!shown.result.ok) return html`<${ErrorCard} error=${shown.result.error} s=${live} />`;
    if (commit && !set?.commit) return html`<div class="p-empty">${L('Этого коммита больше нет.', 'This commit is gone.')}</div>`;
    if (base && !noGit && !set?.base) return html`<div class="p-empty">${L(`У этой ветки нет общих коммитов с ${base.name}.`, `This branch has no commits in common with ${base.name}.`)}</div>`;
    if (files.length === 0) return html`<div class="p-empty">${set?.scope === 'session' ? L('Правок агента нет.', 'No edits by the agent.') : L('Изменений нет.', 'No changes.')}</div>`;
    return html`${files.map((f, i) => html`<${FileSection} key=${f.id} s=${live} f=${f} drawn=${drawn[i]} target=${noGit ? { scope: 'session' } : target} commit=${commit} open=${isOpen(f)} seen=${seen.has(f)} onSend=${send} />`)}
      ${set!.omitted > 0 && html`<div class="p-note">${L(`Не показано файлов: ${set!.omitted}.`, `Files not shown: ${set!.omitted}.`)}</div>`}`;
  };
  return html`<div class=${`chg${finding(s).value.open ? ' finding' : ''}`} ref=${root} onKeyDown=${onKey}>
    ${live && html`<div class="chg-top"><div class="chg-bar">
      ${noGit ? html`<span class="chg-only">${SCOPE.session()}</span>` : html`<${PickButton} framed tipWhenCut text=${label} aria-label=${`${L('Показано', 'Shown')}: ${label}`} onClick=${pick} />`}
      <${DiffStat} added=${totals.add} removed=${totals.del} />
      <span class="grow"></span>
      ${stops.length > 0 && html`<${IconButton} small icon=${IC.up} label=${L('Предыдущее изменение', 'Previous change')} onClick=${() => jump(-1)} />
        <${IconButton} small icon=${IC.down} label=${L('Следующее изменение', 'Next change')} onClick=${() => jump(1)} />`}
      ${files.length > 1 && html`<${IconButton} small icon=${anyOpen ? IC.foldAll : IC.unfoldAll} label=${anyOpen ? L('Свернуть все файлы', 'Collapse all files') : L('Развернуть все файлы', 'Expand all files')} onClick=${() => { toggled(s).value = new Map(files.map((f) => [f.id, !anyOpen])); }} />`}
      ${files.length > 0 && html`<${IconButton} small ref=${searchButton} icon=${IC.search} label=${L('Поиск по изменениям', 'Search the changes')} tip=${`${L('Поиск по изменениям', 'Search the changes')} (${comboLabel('mod+f')})`} aria-pressed=${finding(s).value.open} onClick=${() => toggleFind(s, !finding(s).value.open)} />`}
      <${IconButton} small icon=${IC.more} label=${L('Действия', 'Actions')} aria-haspopup="menu" onClick=${more} />
    </div>
    ${finding(s).value.open && html`<${FindBar} s=${live} root=${root} files=${drawn} shownKey=${shown ? key : ''} view=${view} withOpen=${withOpen} onClose=${closeFind} />`}</div>`}
    ${body()}
    ${waiting.length + lostDrafts.length > 0 && html`<div class="chg-send">
      ${lost.length + lostDrafts.length > 0 && html`<div class="chg-lost"><div class="p-note">${L('Не в показанном диффе:', 'Not in the shown diff:')}</div>
        ${lost.map((c) => html`<${CommentCard} key=${c.id} s=${live} c=${c} where=${whereIs(c)} />`)}
        ${lostDrafts.map((d) => html`<${CommentBox} key=${d.id} s=${live} draft=${d} where=${whereIs(d)} onSend=${send} />`)}</div>`}
      ${waiting.length > 0 && html`<div class="row"><${Button} small kind="primary" icon=${IC.up} data-tip=${`${MOD}Enter`} onClick=${() => void send()}>${L(`Отправить ${ruCount(waiting.length, 'комментарий', 'комментария', 'комментариев')}`, `Send ${waiting.length} ${waiting.length === 1 ? 'comment' : 'comments'}`)}<//>
        <${Button} kind="quiet" onClick=${clear}>${L('Удалить', 'Delete')}<//></div>`}
    </div>`}
  </div>`;
}
