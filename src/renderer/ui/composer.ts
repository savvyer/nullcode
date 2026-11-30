/**
 * The composer: one row with "+" (and other `inside` controls), the textarea and the send/stop
 * button; completion lists for registered triggers ("/" commands, "@" files and chats);
 * attachment chips; and the `below` row (project, model, effort, context meter).
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { parseModelRef, providerName } from '../../shared/api.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';
import { call } from '../bridge.ts';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { matchTrigger, slashCommand, tokenAt } from '../logic/completer.ts';
import { baseOf, fmtK, fmtSize } from '../logic/format.ts';
import { modelGroups } from '../logic/models.ts';
import { contextTokens } from '../logic/transcript.ts';
import { isLive, type Completion, type ComposerApi, type ComposerAttachment, type ComposerSlot, type ComposerSlotProps, type ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { EFFORT_LABEL } from './items.ts';
import { toast } from './state.ts';
import { Pick, type PickOption } from './widgets.ts';

let attSeq = 0;
/** A fresh id for a composer attachment. */
export const attachmentId = () => `a${++attSeq}`;

export function Composer({ s }: ViewProps): VNode {
  const val = s.draft.value;
  const [caret, setCaret] = useState(0);
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [found, setFound] = useState<{ token: string; start: number; list: Completion[] } | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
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
    const def = cmd ? reg('commands')?.get(cmd.name) : undefined;
    if (cmd && def) {
      setText('');
      setCaret(0);
      await def.run(s, cmd.args);
      return;
    }
    if (!agent) return;
    const picked = svc('attachments');
    const mentions = picked?.mentions(s, text) ?? [];
    setText('');
    setCaret(0);
    s.attachments.value = [];
    if (await agent.send(s, text, attachments, mentions)) picked?.clear(s);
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
      void agent?.abort(s);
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
    ${atts.length > 0 && html`<div class="att-row">${atts.map((a) => html`<span class="att" key=${a.id} title=${a.kind === 'element' ? a.comment : undefined}>
      <${I} d=${a.kind === 'chat' ? IC.chat : a.kind === 'element' ? IC.pointer : a.fileKind === 'image' ? IC.image : IC.file} /><span class="att-n">${a.name}</span>
      ${a.kind === 'upload' && html`<span class="att-s">${fmtSize(a.size, locale.value)}</span>`}
      <button class="att-x" aria-label=${L('Убрать ', 'Remove ') + a.name} onClick=${() => removeAtt(a)}><${I} d=${IC.x} /></button>
    </span>`)}</div>`}
    <div class="c-line">
      ${slots('inside').map(slot)}
      <textarea id="prompt" ref=${ta} rows="1" aria-label=${L('Сообщение агенту', 'Message to the agent')} placeholder=${L('Опишите задачу', 'Describe the task') + (hints ? '.  ' + hints : '')}
        value=${val} onInput=${(e: Event) => { setText((e.target as HTMLTextAreaElement).value); track(e); setDismissed(null); }} onKeyDown=${onKey} onKeyUp=${track} onClick=${track}></textarea>
      ${busy && empty && isLive(s)
        ? html`<button class="send stop" onClick=${() => agent?.abort(s)} title=${L('Остановить (Esc)', 'Stop (Esc)')} aria-label=${L('Остановить', 'Stop')}><${I} d=${IC.stop} /></button>`
        : html`<button class="send" onClick=${() => void submit()} disabled=${empty} aria-label=${busy ? L('Добавить в очередь', 'Queue') : L('Отправить', 'Send')} title=${busy ? L('Агент получит сообщение после текущего шага', 'The agent gets it after the current step') : L('Отправить (Enter)', 'Send (Enter)')}><${I} d=${IC.up} /></button>`}
    </div>
  </div>
  ${below.length > 0 && html`<div class="c-below">
    ${below.filter(([, t]) => (t.order ?? 50) < 60).map(slot)}<span class="grow"></span>${below.filter(([, t]) => (t.order ?? 50) >= 60).map(slot)}
  </div>`}</div>`;
}

/**
 * Project under the input: switches projects (a new session there) or a folderless chat. Lists the
 * folders that have sessions (most recent activity first) and the current one; any other folder
 * comes through "Another folder…".
 */
export function ProjectPicker({ s }: ComposerSlotProps): VNode {
  const sessions = svc('sessions');
  const cur = s.project.value;
  const known = new Set<string>();
  for (const x of sessions?.list.value ?? []) if (x.kind === 'project') known.add(x.project);
  const paths = cur && !known.has(cur) ? [cur, ...known] : [...known];
  const options: PickOption[] = [
    ...paths.slice(0, 12).map((p): PickOption => [p, baseOf(p)]),
    ['__chat', L('Просто чат', 'Just chat')],
    ['__pick', L('Другая папка…', 'Another folder…')],
  ];
  async function change(v: string) {
    if (!sessions || v === (cur ?? '__chat')) return;
    if (s.id === null) {
      if (v === '__pick') {
        const r = await call('projects.pick');
        if (!r.ok) toast(r.error);
        else if (r.value) {
          s.project.value = r.value.path;
          await sessions.refresh();
        }
      } else s.project.value = v === '__chat' ? null : v;
      return;
    }
    if (v === '__pick') await sessions.newSession();
    else await sessions.startIn(v === '__chat' ? null : v);
  }
  return html`<${Pick} id="project" label=${L('Проект', 'Project')} title=${cur ?? L('Просто чат: без файлов и команд', 'Just chat: no files or commands')} icon=${cur ? IC.folder : IC.chat}
    value=${cur ?? '__chat'} text=${cur ? baseOf(cur) : L('Просто чат', 'Just chat')} options=${options} onChange=${(v: string) => void change(v)} />`;
}

/**
 * Model of the session; the choice also becomes the default. A popover with a search field and the
 * models of every provider with a key, grouped by provider (`modelGroups`).
 */
export function ModelPicker({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const catalog = app?.catalog.value;
  const cur = agent?.effectiveModel(s) ?? '';
  const info = app?.model(cur);
  const keyed = app?.keyed.value;
  const extra = svc('favorites');
  const extraVersion = extra?.version.value;
  // Built only while the popover is open; a feature's group (Favorites) comes first.
  const groups = useMemo(() => {
    if (!open || !keyed || !app) return [];
    const filter = { keyed, query };
    const head = extra?.group(app.model, filter);
    return [...(head ? [head] : []), ...modelGroups(catalog?.models ?? [], filter)];
  }, [open, catalog, keyed, cur, query, extra, extraVersion, locale.value]);
  const flat = useMemo(() => groups.flatMap((g) => g.models), [groups]);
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
  };
  const choose = (ref: string) => {
    setOpen(false);
    if (ref !== cur) void agent?.setModel(s, ref);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (flat.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : flat.length - 1)) % flat.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = flat[Math.min(active, flat.length - 1)];
      if (m) choose(m.ref);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  };
  const offline = catalog?.error ? ` · ${L('список моделей OpenCode Go не обновился, используется ', 'the OpenCode Go model list was not updated; using the ')}${catalog.source === 'cache' ? L('сохранённый', 'saved one') : L('встроенный', 'built-in one')}` : '';
  const title = `${info ? `${providerName(info.provider)} · ${info.id} · ${fmtK(info.contextWindow)}` : cur}${offline}`;
  let n = -1;
  return html`<div class="mp" ref=${boxRef}>
    <button class="pick" title=${title} aria-label=${L('Модель', 'Model')} aria-haspopup="listbox" aria-expanded=${open} onClick=${() => (open ? setOpen(false) : show())}>
      <span class="pick-t">${info?.name ?? (cur ? parseModelRef(cur).id : L('нет моделей', 'no models'))}</span><${I} d=${IC.chevDown} cls="chev" />
    </button>
    ${open && html`<div class="mp-pop">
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
    </div>`}
  </div>`;
}

/** Effort levels the model supports. */
export function EffortPicker({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const levels: ThinkingLevel[] = app?.model(agent?.effectiveModel(s))?.effortLevels ?? ['off'];
  const cur: ThinkingLevel = s.state.value?.thinkingLevel ?? app?.settings.value?.defaultEffort ?? 'medium';
  const text = tx(EFFORT_LABEL[cur]);
  if (levels.length <= 1) return html`<span class="pick static" title=${L('Модель не поддерживает уровни размышлений', 'The model has no thinking levels')}>${tx(EFFORT_LABEL[levels[0] ?? 'off'])}</span>`;
  return html`<${Pick} id="effort" label=${L('Уровень усилий', 'Effort')} value=${cur} text=${text}
    options=${levels.map((l): PickOption => [l, tx(EFFORT_LABEL[l])])} onChange=${(v: string) => void agent?.setEffort(s, v as ThinkingLevel)} />`;
}

/** Context meter: tokens in the model window ("8.8k / 128k"). */
export function CtxMeter({ s }: ComposerSlotProps): VNode {
  const app = svc('app');
  const agent = svc('agent');
  const t = s.t.value;
  const usage = s.stats.value?.contextUsage;
  const window = usage?.contextWindow || s.state.value?.model?.contextWindow || app?.model(agent?.effectiveModel(s))?.contextWindow || 0;
  const tokens = contextTokens(t, usage?.tokens);
  const pct = window ? Math.min(1, tokens / window) : 0;
  const title = window ? L(`Занято ${fmtK(tokens)} из ${fmtK(window)} токенов окна модели (${(pct * 100).toFixed(1)}%). pi сжимает контекст автоматически у предела.`, `${fmtK(tokens)} of ${fmtK(window)} tokens of the model window (${(pct * 100).toFixed(1)}%). pi compacts automatically near the limit.`) : '';
  return html`<div class="ctx" title=${title}><div class="ctx-bar"><i class=${pct > 0.8 ? 'hot' : ''} style=${{ width: `${(pct * 100).toFixed(1)}%` }}></i></div><span>${fmtK(tokens)} / ${window ? fmtK(window) : '—'}</span></div>`;
}

/** "+": the system file dialog; picked files become attachment chips. */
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
