import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { LLAMA_CPP, parseModelRef } from '../../shared/api.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';
import { call } from '../bridge.ts';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { matchTrigger, slashCommand, tokenAt } from '../logic/completer.ts';
import { baseOf, fmtK, fmtSize } from '../logic/format.ts';
import { clampLevel, modelGroups, providerLabel, providerList } from '../logic/models.ts';
import { contextTokens } from '../logic/transcript.ts';
import { isLive, type Completion, type ComposerApi, type ComposerAttachment, type ComposerSlot, type ComposerSlotProps, type ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { EFFORT_LABEL } from './items.ts';
import { toast } from './state.ts';
import { Pick, useEscape, useFitRow, type PickOption } from './widgets.ts';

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
  const tok = tokenAt(val, caret);
  const triggerKey = completers.map(([k]) => k).join(',');

  useEffect(() => {
    const t = tokenAt(val, caret);
    const m = t ? matchTrigger(t, completers.map(([, c]) => c)) : null;
    if (!t || !m) {
      setFound(null);
      return;
    }
    let live = true;
    const run = async () => {
      const list = await m.trigger.items(m.query, s);
      if (live) setFound(list.length ? { token: t.token, start: t.start, list } : null);
    };
    const timer = setTimeout(() => void run(), m.trigger.prefix === '@' ? 80 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [tok?.token, tok?.start, s, triggerKey, s.commands.value]);

  const pop = found && tok && found.token === tok.token && found.start === tok.start && tok.token !== dismissed ? found : null;
  useEffect(() => setSel(0), [pop?.token]);
  useEffect(() => {
    popRef.current?.querySelector('.pop-i.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const fit = () => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };
  useLayoutEffect(fit, [val, locale.value]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    let w = 0;
    const ro = new ResizeObserver(([e]) => {
      const nw = Math.round(e?.contentRect.width ?? 0);
      if (nw !== w) {
        w = nw;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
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
    focus: () => ta.current?.focus(),
  }), [s]);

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
      setText('');
      setCaret(0);
      await def.run(s, cmd.args);
      return;
    }
    const picked = svc('attachments');
    const mentions = picked.mentions(s, text);
    setText('');
    setCaret(0);
    s.attachments.value = [];
    if (await agent.send(s, text, attachments, mentions)) picked.clear(s);
  }

  function onKey(e: KeyboardEvent) {
    if (pop && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : pop.list.length - 1)) % pop.list.length);
      return;
    }
    if (pop && (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
      e.preventDefault();
      const item = pop.list[Math.min(sel, pop.list.length - 1)];
      if (item) choose(item);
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
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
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
  return html`<div class="composer-wrap">${slots('above').map(slot)}<div class="composer">
    ${pop && html`<div class="pop" role="listbox" ref=${popRef}>${pop.list.map((x, i) => {
      const head = x.section && x.section !== section ? html`<div class="pop-h">${x.section}</div>` : null;
      section = x.section;
      return html`${head}<button key=${x.key} role="option" aria-selected=${i === sel} disabled=${!!x.disabled} class=${'pop-i' + (i === sel ? ' on' : '')}
        onMouseDown=${(ev: MouseEvent) => { ev.preventDefault(); choose(x); }} onMouseMove=${() => { if (i !== sel) setSel(i); }}>
        ${x.icon && html`<${I} d=${x.icon} />`}<span class="pop-l">${x.label}</span><span class="pop-d">${x.hint ?? ''}</span></button>`;
    })}</div>`}
    ${atts.length > 0 && html`<div class="att-row">${atts.map((a) => html`<span class="att" key=${a.id} title=${a.kind === 'element' ? a.url : undefined}>
      <${I} d=${a.kind === 'chat' ? IC.chat : a.kind === 'element' ? IC.pointer : a.fileKind === 'image' ? IC.image : IC.file} /><span class="att-n">${a.name}</span>
      ${a.kind === 'upload' && html`<span class="att-s">${fmtSize(a.size, locale.value)}</span>`}
      <button class="att-x" aria-label=${L('Убрать ', 'Remove ') + a.name} onClick=${() => removeAtt(a)}><${I} d=${IC.x} /></button>
    </span>`)}</div>`}
    <div class="c-line">
      ${slots('inside').map(slot)}
      <textarea id="prompt" ref=${ta} rows="1" aria-label=${L('Сообщение агенту', 'Message to the agent')} placeholder=${L('Опишите задачу', 'Describe the task') + (hints ? '.  ' + hints : '')}
        value=${val} onInput=${(e: Event) => { setText((e.target as HTMLTextAreaElement).value); track(e); setDismissed(null); }} onKeyDown=${onKey} onKeyUp=${track} onClick=${track}></textarea>
      ${busy && empty && isLive(s)
        ? html`<button class="send stop" onClick=${() => agent.abort(s)} title=${L('Остановить (Esc)', 'Stop (Esc)')} aria-label=${L('Остановить', 'Stop')}><${I} d=${IC.stop} /></button>`
        : html`<button class="send" onClick=${() => void submit()} disabled=${empty} aria-label=${busy ? L('Добавить в очередь', 'Queue') : L('Отправить', 'Send')} title=${busy ? L('Агент получит сообщение после текущего шага', 'The agent gets it after the current step') : L('Отправить (Enter)', 'Send (Enter)')}><${I} d=${IC.up} /></button>`}
    </div>
  </div>
  ${below.length > 0 && html`<div class="c-below" ref=${belowRef}>
    ${below.filter(([, t]) => (t.order ?? 50) < 60).map(slot)}<span class="grow"></span>${below.filter(([, t]) => (t.order ?? 50) >= 60).map(slot)}
  </div>`}</div>`;
}

export function ProjectPicker({ s }: ComposerSlotProps): VNode {
  const sessions = svc('sessions');
  const cur = s.project.value;
  const known = new Set<string>();
  for (const x of sessions.list.value) if (x.kind === 'project') known.add(x.project);
  const paths = cur && !known.has(cur) ? [cur, ...known] : [...known];
  const options: PickOption[] = [
    ...paths.slice(0, 12).map((p): PickOption => [p, baseOf(p)]),
    ['__nofolder', L('Без папки', 'No folder')],
    ['__pick', L('Другая папка…', 'Another folder…')],
  ];
  async function change(v: string) {
    if (v === (cur ?? '__nofolder')) return;
    if (s.id === null) {
      if (v === '__pick') {
        const r = await call('projects.pick');
        if (!r.ok) toast(r.error);
        else if (r.value) {
          s.project.value = r.value.path;
          await sessions.refresh();
        }
      } else s.project.value = v === '__nofolder' ? null : v;
      return;
    }
    if (v === '__pick') await sessions.newSession();
    else await sessions.startIn(v === '__nofolder' ? null : v);
  }
  return html`<${Pick} id="project" label=${L('Проект', 'Project')} title=${cur ?? L('Без папки: своя пустая папка, удаляется вместе с сессией', 'No folder: an empty folder of its own, deleted with the session')} icon=${cur ? IC.folder : IC.chat}
    value=${cur ?? '__nofolder'} text=${cur ? baseOf(cur) : L('Без папки', 'No folder')} options=${options} onChange=${(v: string) => void change(v)} />`;
}

/** The model and its effort level; either choice also becomes the default. */
export function ModelPicker({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const catalog = app.catalog.value;
  const cur = agent.effectiveModel(s) ?? '';
  const info = app.model(cur);
  const levels: ThinkingLevel[] = info?.effortLevels ?? [];
  const hasLevels = levels.length > 1;
  const level = clampLevel(levels, s.state.value?.thinkingLevel ?? app.settings.value?.defaultEffort ?? 'medium');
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
  /** Closes the popover from inside it: the focused control goes away with it, so the button takes the focus. */
  const leave = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };
  useEscape(open, leave);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  // On open the selected model is active; a new query starts at the top.
  useEffect(() => { setActive(query ? 0 : Math.max(0, flat.findIndex((m) => m.ref === cur))); }, [open, query]);
  useLayoutEffect(() => { listRef.current?.querySelector('.mp-i.on')?.scrollIntoView({ block: 'nearest' }); }, [active, open]);
  useLayoutEffect(() => { if (open) queryRef.current?.focus(); }, [open]);
  const show = () => {
    setQuery('');
    setOpen(true);
    // What is loaded in llama.cpp changes outside the app; the list updates the open popover.
    if (catalog?.llama) void call('llama.refresh');
  };
  const choose = (ref: string) => {
    leave();
    if (ref !== cur) void agent.setModel(s, ref);
    const { provider, id } = parseModelRef(ref);
    if (provider === LLAMA_CPP && (app.model(ref)?.effortLevels.length ?? 0) <= 1) {
      void call('llama.load', { id }).then((r) => { if (!r.ok) toast(r.error); });
    }
  };
  const onKey = (e: KeyboardEvent) => {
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
  return html`<div class="mp" data-shrink="name" ref=${boxRef}>
    <button class="pick" ref=${buttonRef} title=${title} aria-label=${`${L('Модель', 'Model')}: ${name}${levelText && `, ${levelText}`}`} aria-haspopup="dialog" aria-expanded=${open} onClick=${() => (open ? setOpen(false) : show())}>
      <span class="pick-t">${name}</span>${levelText && html`<span class="mp-lv">${levelText}</span>`}<${I} d=${IC.chevDown} cls="chev" />
    </button>
    ${open && html`<div class="mp-pop" role="dialog" aria-label=${L('Модель', 'Model')}>
      <input class="mp-q" type="search" placeholder=${L('Поиск модели', 'Search models')} aria-label=${L('Поиск модели', 'Search models')} ref=${queryRef}
        value=${query} onInput=${(e: Event) => setQuery((e.target as HTMLInputElement).value)} onKeyDown=${onKey} />
      <div class="mp-list" role="listbox" ref=${listRef}>
        ${groups.map((g) => html`<div class="pop-h" key=${'h:' + g.key}>${g.name}</div>
          ${g.models.map((m) => {
            n += 1;
            const i = n;
            return html`<button key=${g.key + ':' + m.ref} role="option" aria-selected=${m.ref === cur} class=${'mp-i' + (i === Math.min(active, flat.length - 1) ? ' on' : '') + (m.ref === cur ? ' cur' : '')}
              onClick=${() => choose(m.ref)}>
              <span class="pop-l">${m.name}</span>${m.free && html`<span class="mp-free">${L('бесплатно', 'free')}</span>`}<span class="pop-d">${fmtK(m.contextWindow)}</span></button>`;
          })}`)}
        ${flat.length === 0 && html`<div class="mp-empty">${keyed?.size ? L('Ничего не найдено', 'Nothing found') : L('Нет подключённых провайдеров: добавьте ключ в настройках', 'No connected providers: add a key in Settings')}</div>`}
      </div>
      ${hasLevels && html`<div class="mp-lvs" role="group" aria-label=${L('Уровень усилий', 'Effort')}><div class="pop-h">${L('Уровень усилий', 'Effort')}</div>
        ${levels.map((l) => html`<button key=${l} aria-pressed=${l === level} onClick=${() => chooseLevel(l)}>${tx(EFFORT_LABEL[l])}</button>`)}</div>`}
    </div>`}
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
  return html`<div class="ctx" role="meter" aria-label=${L('Контекст', 'Context')} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${percent} aria-valuetext=${text} title=${text}>
    <div class="ctx-bar"><i class=${pct > 0.8 ? 'hot' : ''} style=${{ width: `${(pct * 100).toFixed(1)}%` }}></i></div></div>`;
}

export function AttachButton({ api }: ComposerSlotProps): VNode {
  async function pick() {
    const r = await call('files.pickAttachments');
    if (!r.ok) {
      toast(r.error);
      return;
    }
    for (const a of r.value) api.attach({ id: attachmentId(), kind: 'upload', token: a.token, name: a.name, size: a.size, fileKind: a.kind });
  }
  return html`<button class="icon-btn" title=${L('Добавить файлы', 'Add files')} aria-label=${L('Добавить файлы', 'Add files')} onClick=${() => void pick()}><${I} d=${IC.plus} /></button>`;
}
