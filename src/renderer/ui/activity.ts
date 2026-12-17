import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { locale } from '../i18n.ts';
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

/** The line at the end of a chat while something goes on in it. */
export function Working({ text, since, children }: { text: string; since?: number | undefined; children?: ComponentChildren }): VNode {
  return html`<div class="working" role="status"><span class="spin"></span><span>${text}…</span>${since !== undefined && html`<${Elapsed} key=${since} since=${since} />`}${children}</div>`;
}
