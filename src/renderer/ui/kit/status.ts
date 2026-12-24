import { html } from 'htm/preact';
import type { VNode } from 'preact';
import type { DiffLine } from '../../../shared/diff.ts';

export function DiffText({ lines }: { lines: DiffLine[] }): VNode {
  return html`${lines.map((l, i) => html`<span key=${i} class=${'dl ' + l.kind}>${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'ctx' ? ' ' : ''}${l.text || (l.kind === 'hunk' ? '' : ' ')}</span>`)}`;
}
