/**
 * The agent's steps between its messages as one line of the chat, opened on demand. While the agent
 * works the last line says what goes on, so there is one sign of work at a time.
 */
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { Component } from 'preact';
import { useState } from 'preact/hooks';
import { L, locale } from '../i18n.ts';
import { fmtDuration } from '../logic/format.ts';
import { failures, flatSteps, stepsText, type Step } from '../logic/steps.ts';
import type { SessionView } from '../types.ts';
import { DiffStat, diffStat } from './items.ts';
import { reg } from '../ctx.ts';
import { I, IC } from './kit/index.ts';
import { Dots } from './activity.ts';
import { itemView } from './shell.ts';

/** A tool registered with a view of nothing (the task list, which stands above the composer). */
export const HIDDEN = () => null;
export const hiddenTool = (name: string): boolean => reg('ui.items').get(`tool:${name}`) === HIDDEN;

function Summary({ steps, stopped }: { steps: Step[]; stopped: boolean }): VNode {
  let added = 0;
  let removed = 0;
  // A stopped call ends as an error too; that is what the user wanted.
  const failed = stopped ? 0 : failures(steps);
  let thought: number | null = null;
  for (const i of steps) {
    if (i.kind === 'thinking') {
      if (i.durationMs !== null) thought = (thought ?? 0) + i.durationMs;
      continue;
    }
    const d = diffStat(i);
    added += d.added;
    removed += d.removed;
  }
  const took = fmtDuration(thought, locale.value);
  return html`<span class="steps-n">${stepsText(steps) || (took ? L(`Размышлял ${took}`, `Thought for ${took}`) : L('Размышлял', 'Thought'))}</span>
    <${DiffStat} added=${added} removed=${removed} />
    ${failed > 0 && html`<span class="steps-f">${L(`ошибок: ${failed}`, `${failed} failed`)}</span>`}`;
}

interface StepsProps { items: Step[]; s: SessionView; stopped?: boolean; /** What goes on, while these are the steps the agent is at. */ live?: ComponentChildren }

function StepsView({ items, s, live, stopped = false }: StepsProps): VNode {
  const [open, setOpen] = useState(false);
  const steps = flatSteps(items, hiddenTool);
  return html`<div class=${'steps' + (live ? ' live' : '')}>
    <button class="steps-h" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      ${live ? html`<${Dots} />${live}` : html`<${Summary} steps=${steps} stopped=${stopped} />`}<${I} d=${IC.chev} cls=${open ? 'rot' : ''} />
    </button>
    ${open && html`<div class="steps-b">${steps.map((it, i) => html`<${itemView(it)!} key=${i} it=${it} s=${s} alone=${!live && steps.length === 1} />`)}</div>`}
  </div>`;
}

/** Renders again only when a step, the session or the live line's presence changes: the chat renders every frame while a reply streams. */
export class Steps extends Component<StepsProps> {
  override shouldComponentUpdate(next: StepsProps): boolean {
    const p = this.props;
    return !!next.live !== !!p.live || next.stopped !== p.stopped || next.s !== p.s || next.items.length !== p.items.length || next.items.some((it, i) => it !== p.items[i]);
  }
  override render(): VNode {
    return html`<${StepsView} ...${this.props} />`;
  }
}
