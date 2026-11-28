/**
 * Renderer entry: loads the plugins into the kernel, renders the shell, loads app data and the
 * session list, then signals `ready` (smoke mode checks the rendered UI after it).
 */
import { html } from 'htm/preact';
import { render } from 'preact';
import { CTX } from './ctx.ts';
import { createHost } from './kernel.ts';
import { PLUGINS } from './plugins/index.ts';
import { App } from './ui/shell.ts';

const host = createHost(CTX, PLUGINS, 'nc.plugins.v1');
CTX.provide('plugin-host', host);
host.start();

const root = document.getElementById('app');
if (!root) throw new Error('missing #app');
render(html`<${App} />`, root);

await CTX.need('sessions').init();
requestAnimationFrame(() => window.nullcode.ready({ heading: document.title, elapsedMs: performance.now() }));
