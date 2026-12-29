import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { LLAMA_CPP, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, parseModelRef, type AttachmentInfo, type RejectedFile } from '../../shared/api.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';
import { call } from '../bridge.ts';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, T, tx } from '../i18n.ts';
import { matchTrigger, slashCommand, tokenAt } from '../logic/completer.ts';
import { baseOf, fmtK, fmtSize } from '../logic/format.ts';
import { clampLevel, modelGroups, providerLabel, providerList } from '../logic/models.ts';
import { contextTokens } from '../logic/transcript.ts';
import { isLive, type Completion, type ComposerApi, type ComposerAttachment, type ComposerSlot, type ComposerSlotProps, type ViewProps } from '../types.ts';
import { EFFORT_LABEL } from './items.ts';
import { openDialogs, I, IC, IconButton, type MenuItem, openMenu, OptionRow, PickButton, Popover, SearchField, useAutoGrow, useFitRow } from './kit/index.ts';
import { composer, toast } from './state.ts';

let attSeq = 0;
export const attachmentId = () => `a${++attSeq}`;

export function Composer({ s }: ViewProps): VNode {
  const val = s.draft.value;
  const [caret, setCaret] = useState(0);
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [found, setFound] = useState<{ token: string; start: number; list: Completion[] } | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const belowRef = useFitRow();
  const agent = svc('agent');
  const busy = s.busy.value;
  const atts = s.attachments.value;
  const completers = sorted(reg('ui.completers'));
  const tok = tokenAt(val, caret, svc('attachments').picked(s));
  const triggerKey = completers.map(([k]) => k).join(',');

  useEffect(() => {
    const t = tokenAt(val, caret, svc('attachments').picked(s));
    const m = t ? matchTrigger(t, completers.map(([, c]) => c)) : null;
    if (!t || !m) {
      setFound(null);
      return;
    }
    let live = true;
    const run = async () => {
      const list = await m.trigger.items(m.query, s, t.start === 0);
      if (live) setFound(list.length ? { token: t.token, start: t.start, list } : null);
    };
    const timer = setTimeout(() => void run(), m.trigger.prefix === '@' ? 80 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [tok?.token, tok?.start, s, triggerKey, s.commands.value]);

  const pop = found && tok && found.token === tok.token && found.start === tok.start && tok.token !== dismissed ? found : null;
  /** Nothing left to complete: Enter sends. A picked file is also noted by `after`. */
  const typed = (x: Completion) => !x.pick && !x.after && x.insert?.trim() === pop?.token;
  useEffect(() => setSel(Math.max(0, pop?.list.findIndex(typed) ?? 0)), [pop?.token]);
  useEffect(() => {
    popRef.current?.querySelector('.opt.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  useAutoGrow(ta, [val, locale.value]);
  useEffect(() => {
    ta.current?.focus();
  }, [s]);

  const place = (p: number) => requestAnimationFrame(() => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(p, p);
    setCaret(p);
  });
  const setText = (text: string) => { s.draft.value = text; };
  // One object per view, so the composer controls do not re-render with every keystroke.
  const api = useMemo<ComposerApi>(() => ({
    insert(text) {
      const el = ta.current;
      const cur = s.draft.value;
      const pos = el?.selectionStart ?? cur.length;
      const pre = cur.slice(0, pos);
      const add = (pre && !/\s$/.test(pre) ? ' ' : '') + text;
      s.draft.value = pre + add + cur.slice(pos);
      place(pos + add.length);
    },
    attach(a: ComposerAttachment) {
      const list = s.attachments.value;
      const same = (x: ComposerAttachment) => (a.kind === 'chat' ? x.kind === 'chat' && x.sessionId === a.sessionId : x.kind === 'upload' && x.token === a.token);
      if (!list.some(same)) s.attachments.value = [...list, a];
      requestAnimationFrame(() => ta.current?.focus());
    },
    // A full-screen panel that hides it may close with the same click.
    focus: () => requestAnimationFrame(() => ta.current?.focus()),
  }), [s]);
  useEffect(() => {
    composer.api = api;
    return () => { composer.api = null; };
  }, [api]);

  const [dropping, setDropping] = useState(false);
  // The whole window takes a drop, unless a dialog covers the chat.
  useEffect(() => {
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDropping(openDialogs() === 0);
    };
    // `relatedTarget` is null only when the pointer leaves the window.
    const leave = (e: DragEvent) => { if (!e.relatedTarget) setDropping(false); };
    const drop = (e: DragEvent) => {
      setDropping(false);
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (openDialogs() === 0) void takeFiles(api, e.dataTransfer!.files);
    };
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, [api]);
  const onPaste = (e: ClipboardEvent) => {
    const data = e.clipboardData;
    if (!data || data.files.length === 0) return;
    // Cells and formatted text come with a picture of themselves: their text is what was meant. Files copied in Finder come with their names.
    const text = data.getData('text/plain').trim();
    if (text && text.split(/[\r\n]+/).join() !== [...data.files].map((f) => f.name).join()) return;
    e.preventDefault();
    void takeFiles(api, data.files);
  };

  function choose(e: Completion) {
    if (!pop || e.disabled) return;
    const cur = s.draft.value;
    const before = cur.slice(0, pop.start);
    const rest = cur.slice(caret).replace(/^\S*/, '');
    if (e.pick) {
      e.pick(api);
      setText(before + rest.replace(/^\s/, ''));
      place(before.length);
      return;
    }
    const insert = e.insert ?? '';
    setText(before + insert + rest);
    place(before.length + insert.length);
    e.after?.();
    if (!e.keepOpen) setDismissed(insert.trim() || null);
  }

  async function submit() {
    const text = s.draft.value.trim();
    const attachments = s.attachments.value;
    if (!text && attachments.length === 0) return;
    const cmd = slashCommand(text);
    const def = cmd ? reg('commands').get(cmd.name) : undefined;
    if (cmd && def) {
      if (def.needsSession && !isLive(s)) {
        toast(L(`${cmd.name} работает после первого сообщения`, `${cmd.name} works after the first message`));
        return;
      }
      setText('');
      setCaret(0);
      await def.run(s, cmd.args);
      return;
    }
    if (s.sending.value) return;
    const picked = svc('attachments');
    const mentions = picked.mentions(s, text);
    setText('');
    setCaret(0);
    s.attachments.value = [];
    if (await agent.send(s, text, attachments, mentions)) picked.clear(s);
  }

  function onKey(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : pop.list.length - 1)) % pop.list.length);
      return;
    }
    const item = pop?.list[Math.min(sel, pop.list.length - 1)];
    if (item && (e.key === 'Tab' || (e.key === 'Enter' && !typed(item))) && !e.shiftKey) {
      e.preventDefault();
      choose(item);
      return;
    }
    if (pop && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setDismissed(pop.token);
      return;
    }
    if (e.key === 'Escape' && busy && isLive(s)) {
      e.preventDefault();
      e.stopPropagation();
      void agent.abort(s);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }
  const track = (e: Event) => setCaret((e.target as HTMLTextAreaElement).selectionStart);
  const slots = (where: ComposerSlot['place']) => sorted(reg('ui.composer')).filter(([, t]) => t.place === where);
  const slot = ([k, t]: [string, ComposerSlot]) => html`<${t.component} key=${k} s=${s} api=${api} />`;
  const below = slots('below');
  const hints = [completers.some(([, c]) => c.prefix === '/') && L('/ — команды', '/ for commands'), completers.some(([, c]) => c.prefix === '@') && L('@ — файлы и чаты', '@ for files and chats')].filter(Boolean).join(',  ');
  let section: string | undefined;
  const removeAtt = (a: ComposerAttachment) => {
    s.attachments.value = s.attachments.value.filter((x) => x !== a);
    if (a.kind === 'upload') void call('files.discardAttachment', { token: a.token });
    if (a.kind === 'element') void call('browser.discardElement', { token: a.token });
  };
  const empty = !val.trim() && atts.length === 0;
  return html`<div class="composer-wrap">${slots('above').map(slot)}<div class=${'composer' + (dropping ? ' dropping' : '')}>
    ${pop && html`<div class="pop" role="listbox" ref=${popRef}>${pop.list.map((x, i) => {
      const head = x.section && x.section !== section ? html`<div class="opt-h">${x.section}</div>` : null;
      section = x.section;
      return html`${head}<${OptionRow} key=${x.key} role="option" aria-selected=${i === sel} disabled=${!!x.disabled} on=${i === sel} icon=${x.icon} label=${x.label} hint=${x.hint} mono
        onMouseDown=${(ev: MouseEvent) => { ev.preventDefault(); choose(x); }} onMouseMove=${() => { if (i !== sel) setSel(i); }} />`;
    })}</div>`}
    ${atts.length > 0 && html`<div class="att-row">${atts.map((a) => html`<span class="att" key=${a.id} data-tip=${a.kind === 'element' ? a.url : undefined}>
      <${I} d=${a.kind === 'chat' ? IC.chat : a.kind === 'element' ? IC.pointer : a.fileKind === 'image' ? IC.image : IC.file} /><span class="att-n">${a.name}</span>
      ${a.kind === 'upload' && html`<span class="att-s">${fmtSize(a.size, locale.value)}</span>`}
      <button class="att-x" aria-label=${L('Убрать ', 'Remove ') + a.name} onClick=${() => removeAtt(a)}><${I} d=${IC.x} /></button>
    </span>`)}</div>`}
    <div class="c-line">
      ${slots('inside').map(slot)}
      <textarea id="prompt" ref=${ta} rows="1" aria-label=${L('Сообщение агенту', 'Message to the agent')} placeholder=${L('Опишите задачу', 'Describe the task') + (hints ? '.  ' + hints : '')}
        value=${val} onInput=${(e: Event) => { setText((e.target as HTMLTextAreaElement).value); track(e); setDismissed(null); }} onPaste=${onPaste} onKeyDown=${onKey} onKeyUp=${track} onClick=${track}></textarea>
      ${busy && empty && isLive(s)
        ? html`<button class="send stop" onClick=${() => agent.abort(s)} data-tip=${L('Остановить (Esc)', 'Stop (Esc)')} aria-label=${L('Остановить', 'Stop')}><${I} d=${IC.stop} /></button>`
        : html`<button class="send" onClick=${() => void submit()} disabled=${empty || s.sending.value} aria-label=${busy ? L('Добавить в очередь', 'Queue') : L('Отправить', 'Send')} data-tip=${busy ? L('Агент получит сообщение после текущего шага', 'The agent gets it after the current step') : L('Отправить (Enter)', 'Send (Enter)')}><${I} d=${IC.up} /></button>`}
    </div>
  </div>
  ${below.length > 0 && html`<div class="c-below" ref=${belowRef}>
    ${below.filter(([, t]) => (t.order ?? 50) < 60).map(slot)}<span class="grow"></span>${below.filter(([, t]) => (t.order ?? 50) >= 60).map(slot)}
  </div>`}</div>`;
}

export function ProjectPicker({ s }: ComposerSlotProps): VNode {
  const sessions = svc('sessions');
  const cur = s.project.value;
  const choose = async (project: string | null) => {
    if (project === cur) return;
    if (s.id === null) s.project.value = project;
    else await sessions.startIn(project);
  };
  const pickFolder = async () => {
    if (s.id !== null) return sessions.newSession();
    const r = await call('projects.pick');
    if (!r.ok) toast(r.error);
    else if (r.value) {
      s.project.value = r.value.path;
      await sessions.refresh();
    }
  };
  const text = cur ? baseOf(cur) : L('Без папки', 'No folder');
  const show = (e: MouseEvent) => {
    const known = new Set(sessions.list.peek().filter((x) => x.kind === 'project').map((x) => x.project));
    const paths = cur && !known.has(cur) ? [cur, ...known] : [...known];
    openMenu(e, L('Проект', 'Project'), [
      ...paths.slice(0, 12).map((p): MenuItem => ({ label: baseOf(p), icon: IC.folder, checked: p === cur, run: () => void choose(p) })),
      { label: T('Без папки', 'No folder'), icon: IC.chat, checked: cur === null, divider: paths.length > 0, run: () => void choose(null) },
      { label: T('Другая папка…', 'Another folder…'), icon: IC.plus, run: () => void pickFolder() },
    ]);
  };
  return html`<${PickButton} id="project" shrink="name-icon" icon=${cur ? IC.folder : IC.chat} text=${text} aria-label=${`${L('Проект', 'Project')}: ${text}`}
    data-tip=${cur ?? L('Без папки: своя пустая папка, удаляется вместе с сессией', 'No folder: an empty folder of its own, deleted with the session')} onClick=${show} />`;
}

/** Tells of a session whose model is gone, and what answers instead. */
export function LostModel({ s }: ComposerSlotProps): VNode | null {
  const app = svc('app');
  const agent = svc('agent');
  const lost = agent.lostModel(s);
  if (!lost) return null;
  const name = (ref: string) => app.model(ref)?.name ?? parseModelRef(ref).id;
  const now = agent.effectiveModel(s);
  const { provider } = parseModelRef(now);
  // With its provider: another one may have a model of the same name.
  const stand = `${name(now)} (${providerLabel(app.catalog.value, provider)})`;
  return html`<div class="note warning lost-model" role="status"><span>${L(`Модель ${name(lost)} больше недоступна.`, `The model ${name(lost)} is no longer available.`)} ${now !== lost && app.keyFor(provider)
    ? L(`Дальше отвечает ${stand}.`, `${stand} answers from now on.`)
    : L('Выберите другую.', 'Pick another one.')}</span></div>`;
}

/** The model and its effort level, for this session only: the defaults are set in Settings. */
export function ModelPicker({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const catalog = app.catalog.value;
  const cur = agent.effectiveModel(s) ?? '';
  const info = app.model(cur);
  const levels: ThinkingLevel[] = info?.effortLevels ?? [];
  const hasLevels = levels.length > 1;
  const level = clampLevel(levels, s.state.value?.thinkingLevel ?? s.choice.value.effort ?? app.settings.value?.defaultEffort ?? 'medium');
  const keyed = app.keyed.value;
  const extra = svc('favorites');
  const extraVersion = extra.version.value;
  // Built only while the popover is open; a feature's group (Favorites) comes first.
  const groups = useMemo(() => {
    if (!open || !keyed) return [];
    const filter = { keyed, query };
    const head = extra.group(app.model, filter);
    return [...(head ? [head] : []), ...modelGroups(catalog?.models ?? [], filter, providerList(catalog))];
  }, [open, catalog, keyed, cur, query, extra, extraVersion, locale.value]);
  const flat = useMemo(() => groups.flatMap((g) => g.models), [groups]);
  /** A choice in the popover: the focused control goes away with it, so the button takes the focus. */
  const leave = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };
  // On open the selected model is active; a new query starts at the top.
  useEffect(() => { setActive(query ? 0 : Math.max(0, flat.findIndex((m) => m.ref === cur))); }, [open, query]);
  useLayoutEffect(() => { listRef.current?.querySelector('.opt.on')?.scrollIntoView({ block: 'nearest' }); }, [active, open]);
  useLayoutEffect(() => { if (open) queryRef.current?.focus(); }, [open]);
  const show = () => {
    setQuery('');
    setOpen(true);
    // What is loaded in llama.cpp changes outside the app; the list updates the open popover.
    if (catalog?.llama) void call('llama.refresh');
  };
  const choose = (ref: string) => {
    leave();
    // Also the one that stands in for a lost model: picked, it is the session's own.
    if (ref !== cur || agent.lostModel(s)) void agent.setModel(s, ref);
    const { provider, id } = parseModelRef(ref);
    if (provider === LLAMA_CPP && (app.model(ref)?.effortLevels.length ?? 0) <= 1) {
      void call('llama.load', { id }).then((r) => { if (!r.ok) toast(r.error); });
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : flat.length - 1)) % flat.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = flat[Math.min(active, flat.length - 1)];
      if (m) choose(m.ref);
    }
  };
  const chooseLevel = (l: ThinkingLevel) => {
    leave();
    if (l !== level) void agent.setEffort(s, l);
  };
  const offline = catalog?.error ? ` · ${L('список моделей OpenCode Go не обновился, используется ', 'the OpenCode Go model list was not updated; using the ')}${catalog.source === 'cache' ? L('сохранённый', 'saved one') : L('встроенный', 'built-in one')}` : '';
  const title = `${info ? `${providerLabel(catalog, info.provider)} · ${info.id} · ${fmtK(info.contextWindow)}` : cur}${offline}`;
  const name = info?.name ?? (cur ? parseModelRef(cur).id : L('нет моделей', 'no models'));
  const levelText = hasLevels ? tx(EFFORT_LABEL[level]) : '';
  let n = -1;
  return html`<div class="mp" data-shrink="name">
    <${PickButton} ref=${buttonRef} popup="dialog" aria-expanded=${open} text=${name} data-tip=${title} aria-label=${`${L('Модель', 'Model')}: ${name}${levelText && `, ${levelText}`}`} onClick=${() => (open ? setOpen(false) : show())}>
      ${levelText && html`<span class="mp-lv">${levelText}</span>`}
    <//>
    ${open && html`<${Popover} opener=${buttonRef.current!} align="end" role="dialog" label=${L('Модель', 'Model')} cls="mp-pop" onClose=${() => setOpen(false)}>
      <${SearchField} cls="mp-q" placeholder=${L('Поиск модели', 'Search models')} label=${L('Поиск модели', 'Search models')} inputRef=${queryRef}
        value=${query} onInput=${setQuery} onKeyDown=${onKey} />
      <div class="mp-list" role="listbox" ref=${listRef}>
        ${groups.map((g) => html`<div class="opt-h" key=${'h:' + g.key}>${g.name}</div>
          ${g.models.map((m) => {
            n += 1;
            const i = n;
            return html`<${OptionRow} key=${g.key + ':' + m.ref} role="option" aria-selected=${m.ref === cur} on=${i === Math.min(active, flat.length - 1)} cls=${m.ref === cur ? 'cur' : ''}
              label=${m.name} hint=${fmtK(m.contextWindow)} mono onClick=${() => choose(m.ref)}>${g.key !== m.provider && html`<span class="mp-from">${providerLabel(catalog, m.provider)}</span>`}${m.free && html`<span class="mp-free">${L('бесплатно', 'free')}</span>`}<//>`;
          })}`)}
        ${flat.length === 0 && html`<div class="mp-empty">${keyed?.size ? L('Ничего не найдено', 'Nothing found') : L('Нет подключённых провайдеров: добавьте ключ в настройках', 'No connected providers: add a key in Settings')}</div>`}
      </div>
      ${hasLevels && html`<div class="mp-lvs" role="group" aria-label=${L('Уровень усилий', 'Effort')}><div class="opt-h">${L('Уровень усилий', 'Effort')}</div>
        ${levels.map((l) => html`<button key=${l} aria-pressed=${l === level} onClick=${() => chooseLevel(l)}>${tx(EFFORT_LABEL[l])}</button>`)}</div>`}
    <//>`}
  </div>`;
}

export function CtxMeter({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const t = s.t.value;
  const usage = s.stats.value?.contextUsage;
  const window = usage?.contextWindow || s.state.value?.model?.contextWindow || app.model(agent.effectiveModel(s))?.contextWindow || 0;
  const tokens = contextTokens(t, usage?.tokens);
  const pct = window ? Math.min(1, tokens / window) : 0;
  const percent = Math.round(pct * 100);
  const text = window ? `${fmtK(tokens)} / ${fmtK(window)} · ${percent}%` : `${fmtK(tokens)} / —`;
  return html`<div class="ctx" role="meter" aria-label=${L('Контекст', 'Context')} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${percent} aria-valuetext=${text} data-tip=${text}>
    <div class="ctx-bar"><i class=${pct > 0.8 ? 'hot' : ''} style=${{ width: `${(pct * 100).toFixed(1)}%` }}></i></div></div>`;
}

function attachAll(api: ComposerApi, attachments: AttachmentInfo[], rejected: RejectedFile[]): void {
  for (const a of attachments) api.attach({ id: attachmentId(), kind: 'upload', token: a.token, name: a.name, size: a.size, fileKind: a.kind });
  if (rejected.length === 0) return;
  const why = {
    'too-large': L('слишком большой', 'too large'),
    'unsupported-file': L('не текст и не PNG, JPEG, GIF или WebP', 'not text, PNG, JPEG, GIF or WebP'),
    unreadable: L('не читается', 'cannot be read'),
  };
  toast(L('Не приложены: ', 'Not attached: ') + rejected.map((f) => `${f.name} (${why[f.reason]})`).join(', '));
}

/** Attaches files pasted or dropped into the window. */
async function takeFiles(api: ComposerApi, list: FileList): Promise<void> {
  const files: Array<{ name: string; data: Uint8Array }> = [];
  const rejected: RejectedFile[] = [];
  for (const file of [...list].slice(0, MAX_ATTACHMENTS)) {
    if (file.size > MAX_ATTACHMENT_BYTES) {
      rejected.push({ name: file.name, reason: 'too-large' });
      continue;
    }
    try {
      files.push({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    } catch {
      // A folder, or a file that is gone.
      rejected.push({ name: file.name, reason: 'unreadable' });
    }
  }
  const r = await call('files.addAttachments', { files });
  if (!r.ok) return toast(r.error);
  attachAll(api, r.value.attachments, [...rejected, ...r.value.rejected]);
}

const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');

export function AttachButton({ api }: ComposerSlotProps): VNode {
  async function pick() {
    const r = await call('files.pickAttachments');
    if (!r.ok) {
      toast(r.error);
      return;
    }
    attachAll(api, r.value.attachments, r.value.rejected);
  }
  return html`<${IconButton} icon=${IC.plus} label=${L('Добавить файлы', 'Add files')} onClick=${() => void pick()} />`;
}
