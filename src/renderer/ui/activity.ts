import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Activity } from '../../shared/activity.ts';
import { locale } from '../i18n.ts';
import { activityText } from '../logic/activity.ts';
import { fmtDuration } from '../logic/format.ts';

/** A wait shorter than this needs no count. */
const ELAPSED_FROM_MS = 3000;

/** Time since `since`, counting; empty for the first seconds. */
export function Elapsed({ since }: { since: number }): VNode | null {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  const ms = Date.now() - since;
  // Whole seconds: tenths would jump about.
  return ms < ELAPSED_FROM_MS ? null : html`<span class="elapsed">${fmtDuration(ms < 10_000 ? 1000 * Math.floor(ms / 1000) : ms, locale.value).replace(/[.,]0/, '')}</span>`;
}

export const doing = (a: Activity | null): string => `${activityText(a)}…`;

/** The one sign of work in a chat. */
export const Dots = (): VNode => html`<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>`;

/** Between two steps the model is asked again, mostly for less than this: the line keeps what it said. */
const CALM_MS = 1500;

/** What the agent does, and since when it works. */
export function Doing({ activity: a, since }: { activity: Activity | null; since: number | null }): VNode {
  const [, tick] = useState(0);
  const shown = useRef('');
  /** Since when nothing is known: a subagent, for one, may wait for its command long after its reply. */
  const idleFrom = useRef(0);
  idleFrom.current = a ? 0 : idleFrom.current || Date.now();
  const between = a === null || a.kind === 'waiting' || a.kind === 'prefill';
  const wait = between && shown.current ? CALM_MS - (Date.now() - (a?.since ?? idleFrom.current)) : 0;
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), wait);
    return () => clearTimeout(timer);
  }, [a?.kind, a?.since]);
  if (!shown.current || wait <= 0) shown.current = doing(a);
  const from = since ?? a?.since;
  return html`<span class="shim">${shown.current}</span>${from !== undefined && html`<${Elapsed} key=${from} since=${from} />`}`;
}

/** The line at the end of a chat while something goes on in it. */
export function Working({ text, children }: { text?: string; children?: ComponentChildren }): VNode {
  return html`<div class="working"><${Dots} />${text && html`<span>${text}…</span>`}${children}</div>`;
}
