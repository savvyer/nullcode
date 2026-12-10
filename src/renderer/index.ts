/** Signals `ready` only after app data and the session list load (smoke mode checks the rendered UI after it). */
import { html } from 'htm/preact';
import { render } from 'preact';
import { errorMessage } from '../shared/errors.ts';
import { CTX } from './ctx.ts';
import { FEATURES } from './features/index.ts';
import { L } from './i18n.ts';
import { App } from './ui/shell.ts';

const root = document.getElementById('app');
if (!root) throw new Error('missing #app');
try {
  for (const feature of FEATURES) feature(CTX);
} catch (error) {
  // Nothing renders without every feature: show why instead of an empty window.
  root.textContent = `${L('nullcode не запустился', 'nullcode failed to start')}: ${errorMessage(error)}`;
  throw error;
}
render(html`<${App} />`, root);

await CTX.need('sessions').init();
requestAnimationFrame(() => window.nullcode.ready({ heading: document.title, elapsedMs: performance.now() }));
