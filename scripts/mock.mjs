#!/usr/bin/env node
import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { bundleOptions, copyRendererStatic, DEFAULT_OUT_DIR, ROOT } from './build.mjs';
import { confinedFile, CONTENT_SECURITY_POLICY, mimeType } from '../src/main/security.ts';

const { values } = parseArgs({ options: { port: { type: 'string', default: '8766' } } });
const port = Number(values.port);
// Outside out/, which `pnpm build` wipes while the mock server may be running.
const outDir = path.join(ROOT, 'out-mock');
await copyRendererStatic(outDir);

const { renderer, microphone } = bundleOptions(DEFAULT_OUT_DIR);
await esbuild.build({ ...microphone, outfile: path.join(outDir, 'microphone.js') });
const ctx = await esbuild.context({
  ...renderer,
  entryPoints: ['src/renderer/mock/main.ts'],
  outfile: path.join(outDir, 'index.js'),
  plugins: [{
    name: 'static',
    setup(build) {
      build.onEnd(async (result) => {
        await copyRendererStatic(outDir);
        console.log(`[mock] ${result.errors.length ? `build failed (${result.errors.length} errors)` : 'built'}`);
      });
    },
  }],
});
await ctx.watch();

createServer(async (req, res) => {
  const file = confinedFile(outDir, new URL(req.url ?? '/', 'http://localhost').pathname);
  if (!file) {
    res.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': mimeType(file), 'Content-Security-Policy': CONTENT_SECURITY_POLICY, 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    // Missing file: answer like a static server.
    res.writeHead(404).end('Not found');
  }
}).listen(port, '127.0.0.1', () => console.log(`[mock] http://localhost:${port}`));
