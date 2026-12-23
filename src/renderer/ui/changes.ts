import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { CheckpointContent } from '../../shared/api.ts';
import type { CheckpointInfo } from '../../shared/checkpoints.ts';
import type { Result } from '../../shared/errors.ts';
import { svc } from '../ctx.ts';
import { L, tx } from '../i18n.ts';
import { diffStats, foldContext, lineDiff, type DiffLine } from '../logic/diff.ts';
import { errorText } from '../logic/errors.ts';
import { toolsById, type ToolItem } from '../logic/transcript.ts';
import { isLive, type ViewProps } from '../types.ts';
import { editDiff, str } from './items.ts';
import { Button, DiffText, I, IC } from './kit/index.ts';
import { toast } from './state.ts';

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
  const [old, setOld] = useState<{ id: string; r: Result<CheckpointContent> } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (isLive(s) && s.loaded.value) void cps.refresh(s);
  }, [s, s.id, s.loaded.value]);
  const changes = changesOf(toolsById(s.t.value), cps.list(s).value);
  const cur = changes.find((c) => c.path === selected) ?? changes[0];
  const cp = cur?.checkpoint ?? null;
  useEffect(() => {
    setConflict(false);
    if (!cp || !isLive(s) || cp.tool !== 'write' || !cp.existed || old?.id === cp.id) return;
    let live = true;
    void cps.content(s, cp.id).then((r) => { if (live) setOld({ id: cp.id, r }); });
    return () => { live = false; };
  }, [cp?.id]);
  if (!cur) return html`<div class="p-empty">${L('Правок в этой сессии пока нет.', 'No edits in this session yet.')}</div>`;

  /** The answer about the file's content before the shown change; null until it comes. */
  const before = cp && old?.id === cp.id ? old.r : null;
  /** Diff lines of a change: its edit, or its write of a new file, or (selected only) its write against the old content. */
  const linesOf = (c: Change): DiffLine[] | null => {
    if (c.tool?.name === 'edit') return c.tool.status === 'error' ? null : editDiff(c.tool);
    if (c.tool?.name !== 'write') return null;
    if (c === cur ? !cp?.existed : c.checkpoint && !c.checkpoint.existed) return created(c.tool);
    return c === cur && before?.ok ? rewritten(c.tool, before.value) : null;
  };
  const missing = (): string => {
    const { tool } = cur;
    if (!tool) return L('Дифф недоступен: правка сделана не инструментом этой сессии (например, из скрипта code mode).', 'No diff: the change was not made by a tool call shown in this session (for example from a code mode script).');
    if (tool.status === 'pending' || tool.status === 'running' || (tool.name === 'write' && !before)) return L('Загружаю дифф…', 'Loading the diff…');
    if (before && !before.ok) return `${L('Не удалось загрузить дифф', 'Could not load the diff')}: ${before.error.message}`;
    if (before?.ok && before.value.binary) return L('Дифф недоступен: прежнее содержимое файла — не текст.', 'No diff: the file\'s old content is not text.');
    if (before) return L('Дифф недоступен: прежнее содержимое файла не сохранено или слишком большое.', 'No diff: the file\'s old content was not stored or is too large.');
    return L('Дифф недоступен: правка не удалась или не оставила данных о себе.', 'No diff: the edit failed or left no record of it.');
  };
  const lines = linesOf(cur);
  const canRevert = !!cp && cp.latest && !cp.reverted && !cp.skipped;
  async function revert(force: boolean) {
    if (!cp || !isLive(s)) return;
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
  const note = !cp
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
      return html`<button key=${c.path} class=${'chg' + (c === cur ? ' on' : '') + (c.reverted ? ' reverted' : '')} data-tip=${c.path} onClick=${() => setSelected(c.path)}>
        <${I} d=${IC.file} /><code>${c.rel}</code>${st && html`<span class="add-n">+${st.add}</span><span class="del-n">−${st.del}</span>`}${c.reverted && html`<span class="st off">${L('откачено', 'reverted')}</span>`}
      </button>`;
    })}</div>`}
    <div class="diff-file"><${I} d=${IC.file} /><code data-tip=${cur.path}>${cur.rel}</code>${lines && html`<span class="add-n">+${stats(lines).add}</span><span class="del-n">−${stats(lines).del}</span>`}</div>
    ${lines
      ? html`<pre class=${'diff' + (cur.reverted ? ' reverted' : '')}><${DiffText} lines=${lines} /></pre>`
      : html`<div class="p-note">${missing()}</div>`}
    ${conflict && html`<div class="err-card"><div class="err-h"><${I} d=${IC.warn} /><b>${tx(errorText({ code: 'conflict', message: '' }).title)}</b></div>
      <div class="err-hint">${L('После правки агента файл изменили. Откат перезапишет эти изменения.', 'The file changed after the agent edited it. Reverting overwrites those changes.')}</div>
      <div class="row"><${Button} small kind="primary" disabled=${busy} onClick=${() => void revert(true)}>${L('Откатить всё равно', 'Revert anyway')}<//><${Button} small onClick=${() => setConflict(false)}>${L('Отмена', 'Cancel')}<//></div></div>`}
    <div class="row">
      <${Button} icon=${IC.undo} disabled=${!canRevert || busy} onClick=${() => void revert(false)}>${cur.reverted ? L('Откачено', 'Reverted') : L('Откатить', 'Revert')}<//>
      <span class="p-note">${note}</span>
    </div>`;
}
