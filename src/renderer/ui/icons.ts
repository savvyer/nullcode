/**
 * Stroke icons (24×24 paths) and the `I` component that draws them.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';

const circ = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const rect = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h${-w}z`;

/** Icon paths by name. */
export const IC = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  plus: 'M12 5v14M5 12h14',
  search: circ(11, 11, 6.5) + 'M20 20l-4.2-4.2',
  /** Plus over minus in a rounded square, as Claude Code's diff button. */
  diff: 'M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3zM12 7.5v5M9.5 10h5M9.5 15.5h5',
  term: 'M4 7l5 5-5 5M12 18h8',
  branch: circ(6, 5, 2) + circ(6, 19, 2) + circ(18, 7, 2) + 'M6 7v10M18 9c0 5-7 4-11 8.4',
  up: 'M12 19V5M6 11l6-6 6 6',
  stop: rect(7, 7, 10, 10),
  chev: 'M9 6l6 6-6 6',
  chevDown: 'M6 9l6 6 6-6',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  x: 'M6 6l12 12M18 6L6 18',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  image: rect(4, 5, 16, 14) + circ(9, 10, 1.6) + 'M20 16l-5-5-8 8',
  refresh: 'M20 11.5A8 8 0 1 1 17.6 6.3M20 4v5h-5',
  shield: 'M12 3l7 3v5.5c0 4.4-3 8-7 9.5-4-1.5-7-5.1-7-9.5V6z',
  folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  chat: 'M4 5h16v11H9l-5 4z',
  gear: circ(12, 12, 3) + 'M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1',
  copy: rect(9, 9, 11, 11) + 'M5 15V5h10',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  key: circ(8, 15, 4) + 'M11 12l9-9M17 6l3 3M15 8l2 2',
  warn: 'M12 4l9 16H3zM12 10v4M12 17v.5',
  undo: 'M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  collapse: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
  more: circ(5, 12, 1) + circ(12, 12, 1) + circ(19, 12, 1),
  pencil: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  puzzle: 'M10 4h4v3a2 2 0 1 0 4 0V6h2v5h-3a2 2 0 1 0 0 4h3v5h-5v-3a2 2 0 1 0-4 0v3H6v-5h3a2 2 0 1 0 0-4H6V6h4z',
} as const;

/**
 * An icon.
 * @param props `d`: path data; `cls`: extra classes.
 * @returns The SVG node.
 */
export function I({ d, cls = '' }: { d: string; cls?: string }): VNode {
  return html`<svg class=${'ic ' + cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${d} /></svg>`;
}
