/**
 * The changes panel: files the agent changed in this session (from checkpoints, or from edit and
 * write tool calls when the checkpoints feature is off), the diff of the selected file's last
 * change, and revert through checkpoints with a forced retry on conflict.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { CheckpointContent } from '../../shared/api.ts';
import type { CheckpointInfo } from '../../shared/checkpoints.ts';
import { svc } from '../ctx.ts';
import { L, tx } from '../i18n.ts';
import { diffStats, foldContext, lineDiff, type DiffLine } from '../logic/diff.ts';
import { errorText } from '../logic/errors.ts';
import { toolsById, type ToolItem } from '../logic/transcript.ts';
import { isLive, type ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { editDiff, str } from './items.ts';
import { toast } from './state.ts';
import { DiffText } from './widgets.ts';

/** Diffs of write calls by tool item: of a new file, and against the checkpoint's old content. */
const createdLines = new WeakMap<ToolItem, DiffLine[]>();
const rewrittenLines = new WeakMap<ToolItem, { old: CheckpointContent; lines: DiffLine[] | null }>();
const statsOf = new WeakMap<DiffLine[], { add: number; del: number }>();

function created(t: ToolItem): DiffLine[] {
  let lines = createdLines.get(t);
  if (!lines) createdLines.set(t, (lines = lineDiff(null, str(t.args['content']))));
  return lines;
}

function rewritten(t: ToolItem, old: CheckpointContent): DiffLine[] | null {
  const known = rewrittenLines.get(t);
  if (known?.old === old) return known.lines;
  const lines = old.text !== null ? foldContext(lineDiff(old.text, str(t.args['content']))) : null;
  rewrittenLines.set(t, { old, lines });
  return lines;
}

function stats(lines: DiffLine[]): { add: number; del: number } {
  let st = statsOf.get(lines);
  if (!st) statsOf.set(lines, (st = diffStats(lines)));
  return st;
}

/** One changed file of the session. */
interface Change {
  path: string;
  rel: string;
  tool: ToolItem | undefined;
  checkpoint: CheckpointInfo | null;
  reverted: boolean;
  at: string;
}

function changesOf(tools: Map<string, ToolItem>, cps: CheckpointInfo[] | null): Change[] {
  if (cps && cps.length) {
    const byPath = new Map<string, CheckpointInfo[]>();
    for (const cp of cps) byPath.set(cp.path, [...(byPath.get(cp.path) ?? []), cp]);
    return [...byPath.values()].map((list) => {
      const cp = list.find((c) => c.latest) ?? list[list.length - 1]!;
      return { path: cp.path, rel: cp.relPath, tool: tools.get(cp.toolCallId), checkpoint: cp, reverted: list.every((c) => c.reverted), at: cp.timestamp };
    }).sort((a, b) => b.at.localeCompare(a.at));
  }
  const out = new Map<string, Change>();
  for (const t of tools.values()) {
    if ((t.name !== 'edit' && t.name !== 'write') || t.status !== 'done') continue;
    const p = typeof t.args['path'] === 'string' ? t.args['path'] : '';
    if (p) out.set(p, { path: p, rel: p, tool: t, checkpoint: null, reverted: false, at: '' });
  }
  return [...out.values()].reverse();
}

export function ChangesPanel({ s }: ViewProps): VNode {
  const cps = svc('checkpoints');
  const [selected, setSelected] = useState<string | null>(null);
  const [old, setOld] = useState<{ id: string; content: CheckpointContent } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (cps && isLive(s) && s.loaded.value) void cps.refresh(s);
  }, [s, s.id, s.loaded.value, !!cps]);
  const changes = changesOf(toolsById(s.t.value), cps?.list(s).value ?? null);
  const cur = changes.find((c) => c.path === selected) ?? changes[0];
  const cp = cur?.checkpoint ?? null;
  useEffect(() => {
    setConflict(false);
    if (!cps || !cp || !isLive(s) || cp.tool !== 'write' || !cp.existed || old?.id === cp.id) return;
    void cps.content(s, cp.id).then((r) => { if (r.ok) setOld({ id: cp.id, content: r.value }); });
  }, [cp?.id]);
  if (!cur) return html`<div class="p-empty">${L('Правок в этой сессии пока нет.', 'No edits in this session yet.')}</div>`;

  /** Diff lines of a change: its edit, or its write of a new file, or (selected only) its write against the old content. */
  const linesOf = (c: Change): DiffLine[] | null => {
    if (c.tool?.name === 'edit') return c.tool.status === 'error' ? null : editDiff(c.tool);
    if (c.tool?.name !== 'write') return null;
    if (c === cur ? !cp?.existed : c.checkpoint && !c.checkpoint.existed) return created(c.tool);
    return c === cur && cp && old?.id === cp.id ? rewritten(c.tool, old.content) : null;
  };
  const lines = linesOf(cur);
  const canRevert = !!cps && !!cp && cp.latest && !cp.reverted && !cp.skipped;
  async function revert(force: boolean) {
    if (!cps || !cp || !isLive(s)) return;
    setBusy(true);
    const r = await cps.revert(s, cp.path, force);
    setBusy(false);
    if (r.ok) {
      setConflict(false);
      await cps.refresh(s);
    } else if (r.error.code === 'conflict') setConflict(true);
    else if (r.error.code === 'busy') toast(L('Агент работает: откатить правку можно после конца хода.', 'The agent is working: revert the change once the turn ends.'));
    else toast(r.error);
  }
  const note = !cps
    ? L('Функция «Снимки файлов» выключена — откат недоступен.', 'The File checkpoints feature is off — revert is unavailable.')
    : !cp
      ? L('Снимка этой правки нет.', 'There is no checkpoint for this edit.')
      : cp.skipped
        ? L('Снимок не сохранён (файл слишком большой или нечитаемый).', 'No snapshot was stored (the file was too large or unreadable).')
        : cur.reverted
          ? L('Изменения файла откачены.', 'The changes to this file were reverted.')
          : L('Снимок сделан перед правкой, git не нужен. Откат отменяет последнюю правку файла.', 'Snapshot taken before the edit; no git needed. Revert undoes the last change of the file.');
  return html`
    ${changes.length > 1 && html`<div class="chg-list">${changes.map((c) => {
      const l = linesOf(c);
      const st = l ? stats(l) : null;
      return html`<button key=${c.path} class=${'chg' + (c === cur ? ' on' : '') + (c.reverted ? ' reverted' : '')} title=${c.path} onClick=${() => setSelected(c.path)}>
        <${I} d=${IC.file} /><code>${c.rel}</code>${st && html`<span class="add-n">+${st.add}</span><span class="del-n">−${st.del}</span>`}${c.reverted && html`<span class="st off">${L('откачено', 'reverted')}</span>`}
      </button>`;
    })}</div>`}
    <div class="diff-file"><${I} d=${IC.file} /><code title=${cur.path}>${cur.rel}</code>${lines && html`<span class="add-n">+${stats(lines).add}</span><span class="del-n">−${stats(lines).del}</span>`}</div>
    ${lines
      ? html`<pre class=${'diff' + (cur.reverted ? ' reverted' : '')}><${DiffText} lines=${lines} /></pre>`
      : html`<div class="p-note">${cur.tool ? L('Загружаю дифф…', 'Loading the diff…') : L('Дифф недоступен: правка сделана не инструментом этой сессии (например, из скрипта code mode).', 'No diff: the change was not made by a tool call shown in this session (for example from a code mode script).')}</div>`}
    ${conflict && html`<div class="err-card"><div class="err-h"><${I} d=${IC.warn} /><b>${tx(errorText({ code: 'conflict', message: '' }).title)}</b></div>
      <div class="err-hint">${L('После правки агента файл изменили. Откат перезапишет эти изменения.', 'The file changed after the agent edited it. Reverting overwrites those changes.')}</div>
      <div class="row"><button class="btn sm primary" disabled=${busy} onClick=${() => void revert(true)}>${L('Откатить всё равно', 'Revert anyway')}</button><button class="btn sm" onClick=${() => setConflict(false)}>${L('Отмена', 'Cancel')}</button></div></div>`}
    <div class="row">
      <button class="btn" disabled=${!canRevert || busy} onClick=${() => void revert(false)}><${I} d=${IC.undo} />${cur.reverted ? L('Откачено', 'Reverted') : L('Откатить', 'Revert')}</button>
      <span class="p-note">${note}</span>
    </div>`;
}
