import { html } from 'htm/preact';
import type { VNode } from 'preact';
import type { DiffLine } from '../../logic/diff.ts';
import type { ToolStatus } from '../../logic/transcript.ts';
import { I, IC } from './icons.ts';

export function Status({ st }: { st: ToolStatus }): VNode {
  if (st === 'running' || st === 'pending') return html`<span class="spin"></span>`;
  if (st === 'done') return html`<${I} d=${IC.check} />`;
  return html`<${I} d=${IC.x} />`;
}

export function DiffText({ lines }: { lines: DiffLine[] }): VNode {
  return html`${lines.map((l, i) => html`<span key=${i} class=${'dl ' + l.kind}>${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'ctx' ? ' ' : ''}${l.text || (l.kind === 'hunk' ? '' : ' ')}</span>`)}`;
}
