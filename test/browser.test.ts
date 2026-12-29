import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';
import { createBrowser, DESCRIPTION } from '../pi-package/extensions/browser.ts';
import { ACTION_DEFS, help, usage } from '../src/shared/browser-actions.ts';
import { DEFAULT_EMULATION, DEVICES, MAX_VIEWPORT, MIN_VIEWPORT, emulatedViewport, fitDevice, isBrowserReply, isBrowserRequest, isOpenableUrl, normalizeAddress, parseKey, urlPattern, BROWSER_ACTIONS, BROWSER_REPLY_COMMAND, BROWSER_CHANNEL } from '../src/shared/browser.ts';
import { elementBlock, INLINE_BLOCKS } from '../src/shared/attachment-blocks.ts';
import { decodeArg, encodeArg, parseEvent, parseReply } from '../src/shared/extension-rpc.ts';
import { unwrapWeb } from '../src/shared/web.ts';
import { createHandlers, dispatch } from '../src/main/api.ts';
import { FileService } from '../src/main/files.ts';
import { PageDriver, type Images } from '../src/main/browser/page.ts';
import { drawFrame, MAX_PICTURE_SIDE, planPicture, quadsBox } from '../src/main/browser/picture.ts';
import { formatSnapshot, parseRef, type AxNode } from '../src/main/browser/snapshot.ts';
import { agentUrl, describeMock, emulationPatch, mockRule, runTool, type ToolHost, type ToolTab } from '../src/main/browser/tools.ts';
import { browserCall, parseUserText } from '../src/renderer/logic/transcript.ts';

const tmp = await tempDir('nullcode-browser-');

test('addresses: a scheme is added, only http, https and about:blank open', () => {
  assert.equal(normalizeAddress('localhost:5173'), 'http://localhost:5173/');
  assert.equal(normalizeAddress(':3000/login'), 'http://localhost:3000/login');
  assert.equal(normalizeAddress('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(normalizeAddress('app.test'), 'http://app.test/');
  assert.equal(normalizeAddress('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeAddress('https://example.com'), 'https://example.com/');
  assert.equal(normalizeAddress('about:blank'), 'about:blank');
  for (const bad of ['', 'hello world', 'react', 'file:///etc/passwd', 'javascript:alert(1)', 'chrome://settings', 'ftp://x.org', 'https://user:pw@example.com']) assert.equal(normalizeAddress(bad), null, bad);
  assert.equal(isOpenableUrl('data:text/html,hi'), false);
  assert.equal(isOpenableUrl('http://localhost:3000/'), true);
  assert.equal(agentUrl(' http://localhost:3000 '), 'http://localhost:3000/');
  assert.throws(() => agentUrl('file:///etc/passwd'), /file URLs cannot be opened; serve the folder over HTTP/);
  assert.throws(() => agentUrl('ftp://x.org'), /only http and https/);
});

test('mock patterns match whole URLs with * and ?', () => {
  const p = urlPattern('*/api/orders*');
  assert.ok(p.test('http://localhost:3000/api/orders'));
  assert.ok(p.test('https://x.dev/v1/api/orders?page=2'));
  assert.ok(!p.test('http://localhost:3000/api/users'));
  assert.ok(urlPattern('https://a.b/c?.json').test('https://a.b/c1.json'));
  assert.ok(!urlPattern('https://a.b/c.json').test('https://a.b/cXjson'), 'a dot is literal');
  assert.ok(!urlPattern('https://a.b/').test('https://a.b/x'), 'no implicit wildcard');
});

test('keys: names, letters, modifiers, and typed text only without Control, Alt or Meta', () => {
  assert.deepEqual(parseKey('Enter'), { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', modifiers: 0 });
  assert.deepEqual(parseKey('a'), { key: 'a', code: 'KeyA', keyCode: 65, text: 'a', modifiers: 0 });
  assert.deepEqual(parseKey('Shift+a'), { key: 'A', code: 'KeyA', keyCode: 65, text: 'A', modifiers: 8 });
  assert.deepEqual(parseKey('Control+A'), { key: 'A', code: 'KeyA', keyCode: 65, text: '', modifiers: 2 });
  assert.equal(parseKey('Meta+Shift+ArrowLeft').modifiers, 12);
  assert.equal(parseKey('F5').keyCode, 116);
  assert.equal(parseKey('Control++').key, '+');
  assert.deepEqual([parseKey('+').key, parseKey('+').text, parseKey('+').modifiers], ['+', '+', 0]);
  assert.equal(parseKey('7').code, 'Digit7');
  assert.throws(() => parseKey('Hyper+a'), /unknown modifier/);
  assert.throws(() => parseKey('Return2'), /unknown key/);
});

test('an emulated device is centered in the panel, shrunk to fit and never enlarged', () => {
  const area = { x: 1000, y: 100, width: 440, height: 700 };
  const phone = emulatedViewport({ ...DEFAULT_EMULATION, device: 'iphone-15' })!;
  assert.deepEqual([phone.width, phone.height, phone.mobile], [393, 852, true]);
  const fit = fitDevice(area, phone);
  assert.ok(fit.scale < 1 && fit.height <= area.height - 16 - 24);
  assert.equal(fit.x, area.x + Math.round((area.width - fit.width) / 2));
  const small = fitDevice({ x: 0, y: 0, width: 2000, height: 2000 }, { width: 375, height: 667 });
  assert.deepEqual([small.scale, small.width, small.height], [1, 375, 667]);
  const land = emulatedViewport({ ...DEFAULT_EMULATION, device: 'iphone-se', landscape: true })!;
  assert.deepEqual([land.width, land.height], [667, 375]);
  assert.equal(emulatedViewport(DEFAULT_EMULATION), null, 'responsive fills the view');
  assert.deepEqual(emulatedViewport({ ...DEFAULT_EMULATION, device: 'custom', width: 900, height: 600 }), { width: 900, height: 600, dpr: 1, mobile: false, userAgent: null });
});

test('snapshots: roles, names, states and refs; structure and repeated text left out', () => {
  const nodes: AxNode[] = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, childIds: ['2', '6'], backendDOMNodeId: 1 },
    { nodeId: '2', parentId: '1', role: { value: 'generic' }, childIds: ['3', '4'], backendDOMNodeId: 2 },
    { nodeId: '3', parentId: '2', role: { value: 'heading' }, name: { value: 'Sign in' }, properties: [{ name: 'level', value: { value: 1 } }], childIds: ['3t'], backendDOMNodeId: 3 },
    { nodeId: '3t', parentId: '3', role: { value: 'StaticText' }, name: { value: 'Sign in' }, childIds: ['3i'] },
    { nodeId: '3i', parentId: '3t', role: { value: 'InlineTextBox' }, name: { value: 'Sign in' } },
    { nodeId: '4', parentId: '2', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'a@b.c' }, properties: [{ name: 'focused', value: { value: true } }, { name: 'required', value: { value: false } }], backendDOMNodeId: 40 },
    { nodeId: '6', parentId: '1', ignored: true, childIds: ['7', '8'] },
    { nodeId: '7', parentId: '6', role: { value: 'button' }, name: { value: 'Log "in"' }, properties: [{ name: 'disabled', value: { value: true } }], backendDOMNodeId: 70 },
    { nodeId: '8', parentId: '6', role: { value: 'StaticText' }, name: { value: 'Forgot   your\npassword?' } },
  ];
  assert.equal(formatSnapshot(nodes), [
    '- heading "Sign in" [level=1] [ref=e3]',
    '- textbox "Email" [focused] [ref=e40]: "a@b.c"',
    '- button "Log \\"in\\"" [disabled] [ref=e70]',
    '- text "Forgot your password?"',
  ].join('\n'));
  assert.equal(formatSnapshot([]), '(empty page)');
  const date: AxNode[] = [
    { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
    { nodeId: '2', parentId: '1', role: { value: 'Date' }, name: { value: 'Due' }, value: { value: '2026-12-24' }, backendDOMNodeId: 10, childIds: ['3'] },
    { nodeId: '3', parentId: '2', role: { value: 'spinbutton' }, name: { value: 'Year' }, backendDOMNodeId: 14 },
  ];
  assert.equal(formatSnapshot(date), '- Date "Due" [ref=e10]: "2026-12-24"', 'its parts cannot be filled');
  assert.equal(parseRef(' e70 '), 70);
  assert.throws(() => parseRef('#submit'), /not a ref/);
  const many: AxNode[] = [{ nodeId: 'r', role: { value: 'RootWebArea' }, childIds: Array.from({ length: 3000 }, (_, i) => `n${i}`) }, ...Array.from({ length: 3000 }, (_, i): AxNode => ({ nodeId: `n${i}`, parentId: 'r', role: { value: 'link' }, name: { value: `link number ${i} `.repeat(3) }, backendDOMNodeId: i + 10 }))];
  const cut = formatSnapshot(many);
  assert.ok(cut.length <= 60_200 && cut.endsWith('for the rest]'), 'long pages are cut with a note');
});

test('tool arguments: emulation patches, mock rules', () => {
  const phone = emulationPatch(DEFAULT_EMULATION, { device: 'pixel-8', colorScheme: 'dark' });
  assert.deepEqual([phone.device, phone.colorScheme, phone.network], ['pixel-8', 'dark', 'online']);
  const custom = emulationPatch(phone, { width: 900, height: 700 });
  assert.deepEqual([custom.device, custom.width, custom.height, custom.colorScheme], ['custom', 900, 700, 'dark']);
  assert.throws(() => emulationPatch(DEFAULT_EMULATION, { device: 'nokia-3310' }), /unknown device/);
  assert.throws(() => emulationPatch(DEFAULT_EMULATION, { width: 50 }), /width/);
  assert.throws(() => emulationPatch(DEFAULT_EMULATION, { cpu: 3 }), /cpu/);
  const json = mockRule({ pattern: '*/api/x', body: '{"a":1}' });
  assert.deepEqual([json.status, json.contentType], [200, 'application/json']);
  assert.equal(mockRule({ pattern: '*', status: 503 }).body, '');
  assert.equal(describeMock(mockRule({ pattern: '*/slow', delayMs: 2000 })), '*/slow → pass through after 2000 ms');
  assert.equal(describeMock(mockRule({ pattern: '*/x', abort: true })), '*/x → fail');
  assert.throws(() => mockRule({ pattern: '*/x' }), /give status/);
  assert.throws(() => mockRule({ pattern: '*/x', status: 200, headers: { 'bad name': 'v' } }), /header/);
});

test("the user's tabs are the agent's only after a tabs select; without a tab the agent is told about them", async () => {
  const fakeTab = (id: string, url: string): ToolTab => ({
    id, url: () => url, title: () => `page ${id}`, emulation: { ...DEFAULT_EMULATION },
    page: { navigate: async () => '', documentStatus: () => 200, snapshot: async () => `snapshot of ${id}` } as unknown as PageDriver,
  });
  const tabs = [fakeTab('tab1', 'http://localhost:5173/')];
  let agent: string | null = null;
  const host = {
    agentTab: async () => tabs.find((t) => t.id === agent) ?? null,
    openAgentTab: async () => {
      const tab = fakeTab(`tab${tabs.length + 1}`, 'about:blank');
      tabs.push(tab);
      agent = tab.id;
      return tab;
    },
    tabs: () => tabs.map((t) => ({ ...t, agent: t.id === agent, shown: t.id === 'tab1' })),
    emulate: async () => {},
    newTab: async () => {
      const tab = fakeTab(`tab${tabs.length + 1}`, 'about:blank');
      tab.page.navigate = async (url: string) => {
        if (url.includes('down')) throw new Error(`${url}: net::ERR_CONNECTION_REFUSED`);
        return 'The page is still loading after 30 s.';
      };
      tabs.push(tab);
      agent = tab.id;
      return tab;
    },
    selectTab: (id: string) => {
      agent = id;
      return tabs.find((t) => t.id === id)!;
    },
  } as unknown as ToolHost;
  const run = async (tool: Parameters<typeof runTool>[1], args: Record<string, unknown>) => {
    const reply = await runTool(host, tool, args);
    if (!reply.ok) throw new Error(reply.message);
    return reply;
  };
  const failed = await run('snapshot', {}).catch((e: Error) => e.message);
  assert.match(String(failed), /^you have no tab; the user's tabs: tab1 \(shown to the user\) \(the tabs action lists their pages\)\. If the user asked you to work in one, select it with the tabs action/);
  assert.doesNotMatch(String(failed), /page tab1|localhost/, 'page text stays out of unwrapped errors');
  assert.equal(agent, null);
  assert.match((await run('tabs', { action: 'select', tab: 'tab1' })).text, /Tab tab1 is your tab now/);
  assert.equal((await run('snapshot', {})).page, 'snapshot of tab1');
  agent = null;
  const nav = await run('navigate', { url: 'http://localhost:3000/' });
  assert.match(nav.text, /^Opened your own tab tab2\. The user's tabs: tab1 \(shown to the user\)/);
  assert.equal(agent, 'tab2');
  assert.doesNotMatch((await run('navigate', { url: 'http://localhost:3000/' })).text, /Opened/);
  agent = null;
  assert.match((await run('emulate', { colorScheme: 'dark' })).text, /^Opened your own tab tab3\. The user's tabs: tab1 \(shown to the user\), tab2 .*Emulating/);
  assert.match((await run('tabs', { action: 'new', url: 'http://localhost:1/' })).text, /^Opened tab tab4; it is your tab now\. Now at .*still loading/);
  await assert.rejects(run('tabs', { action: 'new', url: 'http://down.test/' }), /Opened tab tab5; it is your tab now\. The page did not open: .*REFUSED/);
  assert.equal((await run('tabs', { action: 'new' })).text, 'Opened tab tab6; it is your tab now.');
});

test('requests and replies are checked on both sides', () => {
  assert.ok(isBrowserRequest({ id: 'abc_-1', action: 'click', args: { ref: 'e1' } }));
  for (const bad of [{ id: 'a b', action: 'click', args: {} }, { id: 'a', action: 'browser_click', args: {} }, { id: 'a', action: 'click', args: [] }]) assert.ok(!isBrowserRequest(bad), JSON.stringify(bad));
  assert.ok(isBrowserReply({ ok: true, text: 'x', page: 'y', image: { file: '/f.png', mimeType: 'image/png' } }));
  assert.ok(isBrowserReply({ ok: false, message: 'no' }));
  assert.ok(!isBrowserReply({ ok: true }));
  assert.ok(!isBrowserReply({ ok: true, text: 'x', image: { file: 1 } }));
  assert.deepEqual(ACTION_DEFS.map((d) => d.name), [...BROWSER_ACTIONS], 'every action is described, in order');
});

function fakePi(enabled: boolean) {
  const tools = new Map<string, { parameters: { properties: { action: { enum: string[] } } }; execute: (...a: unknown[]) => Promise<{ content: Array<{ type: string; text?: string; data?: string }> }> }>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const notes: string[] = [];
  const pi = { registerTool: (t: { name: string }) => tools.set(t.name, t as never), registerCommand: (name: string, c: unknown) => commands.set(name, c as never) } as unknown as ExtensionAPI;
  createBrowser(enabled)(pi);
  const ctx = { ui: { notify: (m: string) => notes.push(m) }, model: { input: ['text', 'image'] } };
  return { tools, commands, notes, ctx };
}

test('the extension carries a call to the main process and its reply back', async () => {
  assert.equal(fakePi(false).tools.size, 0, 'nothing without NULLCODE_BROWSER=1');
  const { tools, commands, notes, ctx } = fakePi(true);
  assert.deepEqual([...tools.keys()], ['browser']);
  const tool = tools.get('browser')!;
  assert.deepEqual(tool.parameters.properties.action.enum, ['help', ...BROWSER_ACTIONS]);
  const running = tool.execute('call1', { action: 'screenshot', args: { fullPage: true } }, undefined, undefined, ctx);
  const event = parseEvent(notes.shift()!)!;
  assert.equal(event.channel, BROWSER_CHANNEL);
  const request = event.value as { id: string; action: string; args: unknown };
  assert.ok(isBrowserRequest(request));
  assert.deepEqual([request.action, request.args], ['screenshot', { fullPage: true }]);
  const file = path.join(tmp, 'shot.png');
  await writeFile(file, Buffer.from([1, 2, 3]));
  await commands.get(BROWSER_REPLY_COMMAND)!.handler(`n1 ${request.id} ${encodeArg({ ok: true, text: 'Screenshot.', page: 'title: <b>evil</b>', image: { file, mimeType: 'image/png' } })}`, ctx);
  assert.deepEqual(parseReply(notes.shift()!), { nonce: 'n1', text: '{"ok":true}' });
  const result = await running;
  assert.equal(result.content[0]!.text!.split('\n')[0], 'Screenshot.');
  assert.equal(unwrapWeb(result.content[0]!.text!.slice('Screenshot.\n'.length)), 'title: <b>evil</b>', 'page text is wrapped as untrusted');
  assert.deepEqual([result.content[1]!.type, result.content[1]!.data], ['image', 'AQID']);
  assert.ok(!existsSync(file), 'the picture file is deleted once read');

  const failing = tool.execute('call2', { action: 'click', args: { ref: 'e1' } }, undefined, undefined, ctx);
  const click = parseEvent(notes.shift()!)!.value as { id: string; args: unknown };
  const id = click.id;
  await commands.get(BROWSER_REPLY_COMMAND)!.handler(`n2 ${id} ${encodeArg({ ok: false, message: 'element e1 is gone' })}`, ctx);
  await assert.rejects(failing, /^Error: element e1 is gone\nUsage: click ref:string \[double:boolean\] \[button:left\|right\|middle\] \[snapshot:boolean\]$/, 'a failure ends with the usage line');
  notes.shift();

  const aborter = new AbortController();
  const aborted = tool.execute('call3', { action: 'snapshot' }, aborter.signal, undefined, ctx);
  notes.shift();
  aborter.abort();
  await assert.rejects(aborted, /aborted/);
  await commands.get(BROWSER_REPLY_COMMAND)!.handler(`n3 nobody ${encodeArg({ ok: true, text: 'late' })}`, ctx);
  assert.deepEqual(parseReply(notes.shift()!), { nonce: 'n3', text: '{"ok":true}' }, 'a late reply is acknowledged and dropped');
  await commands.get(BROWSER_REPLY_COMMAND)!.handler('n4 x not-base64!', ctx);
  assert.deepEqual(parseReply(notes.shift()!), { nonce: 'n4', text: '{"ok":false}' });
  assert.deepEqual(decodeArg(encodeArg({ a: 'é' })), { a: 'é' });

  const one = await tool.execute('call4', { action: 'help', args: { action: 'wait' } }, undefined, undefined, ctx);
  assert.equal(one.content[0]!.text, help('wait'));
  assert.equal((await tool.execute('call5', { action: 'help' }, undefined, undefined, ctx)).content[0]!.text, help());
  await assert.rejects(tool.execute('call6', { action: 'help', args: { action: 'clik' } }, undefined, undefined, ctx), /^Error: unknown action clik; use one of tabs, .*\nUsage: help \[action:string\]$/);
  await assert.rejects(tool.execute('call7', { action: 'screenshot' }, undefined, undefined, { ...ctx, model: { input: ['text'] } }), /needs a model that accepts images/);
  assert.deepEqual(notes, [], 'help, and a screenshot for a model without images, are answered without the main process');
});

test('the description has a usage line per action; help has the long texts', () => {
  const lines = DESCRIPTION.split('\n');
  assert.deepEqual(lines.slice(1, -1), ACTION_DEFS.map(usage));
  assert.equal(lines.at(-1), 'help [action:string] explains one action or all in detail.');
  const line = (name: string) => usage(ACTION_DEFS.find((d) => d.name === name)!);
  assert.equal(line('snapshot'), 'snapshot');
  assert.equal(line('navigate'), 'navigate url:http(s) URL|back|forward|reload');
  assert.equal(line('wait'), 'wait [text:string] [gone:string] [timeout:0.1..30 seconds]');
  assert.equal(line('fill_form'), 'fill_form fields:[{ref,value}] with string values, "true"|"false" for a checkbox [snapshot:boolean]');
  assert.equal(line('tabs'), 'tabs action:list|new|select|close [url:http(s) URL] [tab:tab id]');
  assert.equal(line('emulate'), `emulate [device:responsive|custom|${DEVICES.map((d) => d.id).join('|')}] [width:${MIN_VIEWPORT}..${MAX_VIEWPORT} CSS px] [height:${MIN_VIEWPORT}..${MAX_VIEWPORT} CSS px] [landscape:boolean] [colorScheme:system|light|dark] [network:online|fast4g|slow3g|offline] [cpu:1|4|6]`);
  assert.equal(help('wait'), 'wait [text:string] [gone:string] [timeout:0.1..30 seconds]\n  Wait until the page shows text and/or a ref or text is gone; with timeout alone, just pause that long.\n  text: Must appear.\n  gone: Ref or text that must go.\n  timeout: Default 10.');
  assert.match(help('emulate'), /\n  device: responsive fills the panel; custom takes width and height\./);
  assert.equal(help('nothing'), help());
  assert.equal(help().split('\n\n').length, BROWSER_ACTIONS.length);
});

test('the main process names what an action misses or does not know', async () => {
  const tab = { id: 'tab1', url: () => 'http://localhost:3000/', title: () => 't', emulation: { ...DEFAULT_EMULATION }, page: {} } as unknown as ToolTab;
  const host = { agentTab: async () => tab, tabs: () => [], emulate: async () => {} } as unknown as ToolHost;
  await assert.rejects(runTool(host, 'click', {}), /^Error: ref is required$/);
  await assert.rejects(runTool(host, 'dialog', {}), /^Error: accept is required$/);
  await assert.rejects(runTool(host, 'mock', { pattern: '*/api/*', status: 503 }), /^Error: action is required$/);
  await assert.rejects(runTool(host, 'screenshot', { full_page: true }), /^Error: unknown argument full_page$/);
  await assert.rejects(runTool(host, 'click', { ref: 'e1', toString: 1 }), /^Error: unknown argument toString$/);
  await assert.rejects(runTool(host, 'wait', {}), /^Error: give text, gone or timeout$/);
  await assert.rejects(runTool(host, 'emulate', { device: 'iPhone 14' }), /^Error: unknown device iPhone 14; use responsive, custom or one of iphone-se, iphone-15, /);
});

test('wait: a timeout alone pauses; timeouts are seconds', async () => {
  const calls: unknown[] = [];
  const page = { pause: async (ms: number) => { calls.push(ms); return 'Waited.'; }, wait: async (o: unknown) => { calls.push(o); return 'Done.'; } };
  const host = { agentTab: async () => ({ id: 'tab1', page }) as unknown as ToolTab } as unknown as ToolHost;
  for (const timeout of [2, 0.5, 30]) await runTool(host, 'wait', { timeout });
  await runTool(host, 'wait', { text: 'Ready', timeout: 8 });
  await runTool(host, 'wait', { gone: 'e4' });
  assert.deepEqual(calls, [2000, 500, 30_000, { text: 'Ready', timeoutMs: 8000 }, { gone: 'e4', timeoutMs: 10_000 }]);
  const noTab = { agentTab: async () => null, tabs: () => [] } as unknown as ToolHost;
  assert.deepEqual(await runTool(noTab, 'wait', { timeout: 0.1 }), { ok: true, text: 'Waited 0.1 s.' }, 'a pause needs no page');
  await assert.rejects(runTool(noTab, 'wait', { text: 'Ready' }), /no page is open/);
  for (const timeout of [0, 0.05, 31, 120, 2000]) await assert.rejects(runTool(host, 'wait', { timeout }), /timeout must be a number in 0\.1\.\.30$/, String(timeout));
});

test('browser calls of sessions written with a tool per action read like the single tool\'s', () => {
  assert.deepEqual(browserCall('browser_click', { ref: 'e3' }), { action: 'click', args: { ref: 'e3' } });
  assert.deepEqual(browserCall('browser', { action: 'click', args: { ref: 'e3' } }), { action: 'click', args: { ref: 'e3' } });
  assert.deepEqual(browserCall('browser', { action: 'snapshot' }), { action: 'snapshot', args: {} });
  assert.equal(browserCall('bash', { command: 'browser' }), null);
  assert.equal(browserCall('browser_tab_list', {}), null, 'another server\'s tool');
});

test('bridge calls of the browser check their arguments before reaching it', async () => {
  const touched: string[] = [];
  const browser = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : (...args: unknown[]) => { touched.push(`${String(prop)} ${JSON.stringify(args)}`); return Promise.resolve({}); }) });
  const handlers = createHandlers({ browser } as never);
  const sessionId = '01a220c8-44c3-77b4-bf2f-af9327bb033c';
  const bad = [
    ['browser.setView', { sessionId, area: { x: 0, y: 0, width: -1, height: 10 } }],
    ['browser.setView', { sessionId: 'x', area: null }],
    ['browser.closeTab', { sessionId, tabId: '../tab1' }],
    ['browser.navigate', { sessionId, tabId: 'tab1', target: '' }],
    ['browser.emulate', { sessionId, tabId: 'tab1', emulation: { ...DEFAULT_EMULATION, cpu: 3 } }],
    ['browser.emulate', { sessionId, tabId: 'tab1', emulation: { ...DEFAULT_EMULATION, width: 99999 } }],
    ['browser.discardElement', { token: 'nope' }],
  ] as const;
  for (const [name, arg] of bad) {
    const r = await dispatch(handlers[name] as never, arg);
    assert.equal(!r.ok && r.error.code, 'invalid-argument', `${name} ${JSON.stringify(arg)}`);
  }
  assert.deepEqual(touched, []);
  assert.equal((await dispatch(handlers['browser.setView'], { sessionId: null, area: null })).ok, true);
  assert.equal((await dispatch(handlers['browser.emulate'], { sessionId, tabId: 'tab3', emulation: { ...DEFAULT_EMULATION, device: 'iphone-15' } })).ok, true);
  assert.deepEqual((touched as string[]).map((t) => t.split(' ')[0]), ['setView', 'emulate']);
});

test('a picked element becomes a prompt block, a picture and a transcript chip', async () => {
  const files = new FileService(null);
  const block = elementBlock('button.login-btn', 'http://localhost:3000/', 'An element the user picked.', true);
  const taken: string[] = [];
  const built = await files.buildPrompt('fix it', [{ kind: 'element', token: 't1' }], {
    cwd: tmp,
    transcript: async () => null,
    element: (token) => {
      taken.push(token);
      return { block, image: { type: 'image', mimeType: 'image/png', data: 'AQID' }, taken: () => { taken.push('forgotten'); } };
    },
  });
  assert.deepEqual(taken, ['t1']);
  built.taken();
  assert.deepEqual(taken, ['t1', 'forgotten'], 'kept until pi took the prompt');
  assert.equal(built.message, `${block}fix it`);
  assert.equal(built.images.length, 1);
  assert.equal(built.message.replace(INLINE_BLOCKS, ''), 'fix it', 'session titles drop the block');
  const parsed = parseUserText(built.message);
  assert.deepEqual(parsed, { chips: [{ kind: 'element', name: 'button.login-btn', path: 'http://localhost:3000/', picture: true }], text: 'fix it' });
  await assert.rejects(files.buildPrompt('x', [{ kind: 'element', token: 't2' }], { cwd: tmp, transcript: async () => null }), /not available/);
});

test('a picked element is pictured as the whole viewport with the element framed', () => {
  const viewport = { width: 1000, height: 800 };
  const plan = planPicture({ x: 100, y: 300, width: 600, height: 34 }, viewport)!;
  assert.equal(plan.factor, 1, 'CSS pixels while the viewport fits');
  assert.deepEqual(plan.frame, { x: 100, y: 300, width: 600, height: 34 });
  assert.deepEqual([plan.beyond, plan.clipped], [{ top: 0, right: 0, bottom: 0, left: 0 }, false]);
  const wide = planPicture({ x: 960, y: 540, width: 96, height: 48 }, { width: 1920, height: 1080 })!;
  assert.equal(wide.factor, MAX_PICTURE_SIDE / 1920, 'a wide viewport is scaled down to the longest side');
  assert.deepEqual(wide.frame, { x: 600, y: 338, width: 60, height: 30 });
  const tall = planPicture({ x: 0, y: -100, width: 1000, height: 3000 }, viewport)!;
  assert.deepEqual([tall.beyond, tall.clipped], [{ top: 100, right: 0, bottom: 2100, left: 0 }, true]);
  assert.deepEqual(tall.frame, { x: 0, y: 0, width: 1000, height: 800 }, 'only the visible part is framed');
  assert.equal(planPicture({ x: 0, y: 900, width: 100, height: 100 }, viewport), null, 'nothing visible');
  const size = { width: 10, height: 10 };
  const bitmap = Buffer.alloc(size.width * size.height * 4);
  drawFrame(bitmap, size, { x: 3, y: 3, width: 4, height: 4 });
  const px = (x: number, y: number) => [...bitmap.subarray((y * size.width + x) * 4, (y * size.width + x) * 4 + 4)].join(',');
  assert.equal(px(1, 1), '170,0,255,255', 'the frame lies outside the element (BGRA magenta)');
  assert.equal(px(4, 4), '0,0,0,0', 'the element itself is untouched');
  assert.equal(px(0, 0), '0,0,0,0');
  assert.deepEqual(quadsBox([[10, 20, 30, 20, 30, 40, 10, 40], [5, 50, 15, 50, 15, 60, 5, 60]]), { x: 5, y: 20, width: 25, height: 40 });
  assert.equal(quadsBox([]), null);
});

test('only a full-page picture uses a clip: viewport, element and picked-element pictures never do (a clip makes the shown tab flicker)', async () => {
  const shots: Array<Record<string, unknown>> = [];
  const pictures: Array<{ viewportWidth: number; options: unknown }> = [];
  const replies: Record<string, unknown> = {
    'Page.getLayoutMetrics': { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 }, cssContentSize: { width: 800, height: 3000 } },
    'Runtime.evaluate': { result: { value: 2 } },
    'DOM.resolveNode': { object: { objectId: 'o1' } },
    'DOM.scrollIntoViewIfNeeded': {},
    'DOM.getContentQuads': { quads: [[100, 100, 300, 100, 300, 140, 100, 140]] },
    'Runtime.callFunctionOn': { result: { value: { label: 'p', selector: 'p', text: 'hi', html: '<p>hi</p>', siblings: ['[picked] p'], styles: {}, components: [], source: null } } },
  };
  const cdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.captureScreenshot') {
        shots.push(params ?? {});
        return { data: 'AAAA' } as never;
      }
      if (!(method in replies)) throw new Error(`unexpected ${method}`);
      return replies[method] as never;
    },
  };
  const images: Images = { picture: (png, viewportWidth, options) => (pictures.push({ viewportWidth, options }), png) };
  const page = new PageDriver(cdp, images);
  await page.screenshot({});
  await page.screenshot({ ref: 'e5' });
  const picked = await page.pickInfo(5);
  assert.equal(shots.length, 3);
  for (const shot of shots) assert.deepEqual(shot, { format: 'png' }, 'the viewport as shown, no clip');
  assert.deepEqual(pictures[1], { viewportWidth: 800, options: { region: { x: 100, y: 100, width: 200, height: 40 }, factor: 1 } }, 'the element is cut out afterwards');
  assert.deepEqual(pictures[2], { viewportWidth: 800, options: { factor: 1, frame: { x: 100, y: 100, width: 200, height: 40 } } }, 'the picked element is framed on the whole viewport');
  assert.match(picked.facts, /magenta frame at 100,100, 200×40 px/);
  await page.screenshot({ fullPage: true });
  assert.deepEqual(shots[3], { format: 'jpeg', quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: 800, height: 3000, scale: 0.5 } });
});

test('fields whose value is picked are set through the native setter; others are typed into', async () => {
  class Input {
    tagName = 'INPUT';
    readOnly = false;
    events: string[] = [];
    type: string;
    #value: string;
    constructor(type: string, value: string) {
      this.type = type;
      this.#value = value;
    }
    get value() { return this.#value; }
    // As Chromium sanitizes: a bad date empties the field, a bad color is black, a range stays in 0..10.
    set value(v: string) {
      if (this.type === 'date') this.#value = /^\d{4}-\d\d-\d\d$/.test(v) ? v : '';
      else if (this.type === 'color') this.#value = /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '#000000';
      else if (this.type === 'range') this.#value = String(Math.min(10, Math.max(0, Number(v))));
      else this.#value = v;
    }
    select() {}
    dispatchEvent(e: Event) { this.events.push(e.type); }
  }
  let field = new Input('date', '');
  const typed: unknown[] = [];
  const keys: Array<Record<string, unknown>> = [];
  const page = new PageDriver({
    send: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Runtime.callFunctionOn') {
        const fn = new Function('HTMLInputElement', `return (${String(params['functionDeclaration'])});`)(Input) as (...args: unknown[]) => unknown;
        try {
          return { result: { value: fn.apply(field, (params['arguments'] as Array<{ value: unknown }>).map((a) => a.value)) } } as never;
        } catch (error) {
          return { result: {}, exceptionDetails: { exception: { description: String(error) } } } as never;
        }
      }
      if (method === 'Input.insertText') typed.push(params['text']);
      if (method === 'Input.dispatchKeyEvent') keys.push(params);
      return { object: { objectId: 'o1' }, result: { value: 'complete' } } as never;
    },
  }, { picture: (png) => png });
  for (const [type, before, value, after] of [['date', '', '2026-12-23', '2026-12-23'], ['range', '5', '9', '9'], ['color', '#000000', '#FF0000', '#ff0000'], ['date', '2026-12-23', '', '']] as const) {
    field = new Input(type, before);
    await page.fill([{ ref: 'e1', value }]);
    assert.deepEqual([field.value, field.events], [after, ['input', 'change']], type);
  }
  for (const [type, before, value] of [['date', '2026-01-02', '23.12.2026'], ['range', '5', '99'], ['color', '#00ff00', 'red']] as const) {
    field = new Input(type, before);
    await assert.rejects(page.type('e1', value, true, false), new RegExp(`the ${type} field does not take`));
    assert.deepEqual([field.value, field.events], [before, []], 'left as it was');
  }
  assert.deepEqual(typed, []);
  field = new Input('text', 'old');
  await page.fill([{ ref: 'e1', value: 'new' }]);
  assert.deepEqual([typed, field.events], [['new'], []]);
  field = new Input('checkbox', '');
  await assert.rejects(page.fill([{ ref: 'e1', value: 'on' }]), /e1 is a checkbox: its value must be "true" or "false"/);
  for (const combo of ['Meta+A', 'Control+a', 'Shift+A']) await page.press(combo);
  assert.deepEqual(keys.filter((k) => k['type'] !== 'keyUp').map((k) => k['commands']), [['selectAll'], ['selectAll'], undefined]);
});

test('a request that failed after its status came shows both', async () => {
  const page = new PageDriver({ send: async () => ({}) as never }, { picture: (png) => png });
  for (const [requestId, status, failed] of [['a', 503, true], ['b', null, true], ['c', 200, false]] as const) {
    page.onEvent('Network.requestWillBeSent', { requestId, type: 'Fetch', request: { url: `http://x.test/${requestId}`, method: 'GET' } });
    if (status) page.onEvent('Network.responseReceived', { requestId, response: { status } });
    if (failed) page.onEvent('Network.loadingFailed', { requestId, canceled: true });
  }
  assert.deepEqual(page.network('', false, true).split('\n').map((l) => l.replace(/^.*→ /, '')), ['503, FAILED canceled (Fetch)', 'FAILED canceled (Fetch)', '200 (Fetch)']);
  assert.match(await page.request('1'), /\nstatus: 503, FAILED canceled\n/);
});

test('a refused download is no page: navigate fails with its address and status, an action that started one says so', async () => {
  const replies: Record<string, unknown> = {
    'Page.getFrameTree': { frameTree: { frame: { id: 'main' } } },
    'DOM.resolveNode': { object: { objectId: 'o1' } },
    'DOM.getContentQuads': { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] },
    'DOM.getNodeForLocation': { backendNodeId: 1 },
    'Runtime.evaluate': { result: { value: 'complete' } },
  };
  let load = (): unknown => ({});
  const page = new PageDriver({ send: async (method: string) => (method === 'Page.navigate' ? load() : replies[method] ?? {}) as never }, { picture: (png) => png });
  const downloads: string[] = [];
  page.onDownload = (file) => downloads.push(file);
  await page.setup('');
  const begin = (url: string) => page.onEvent('Page.downloadWillBegin', { frameId: 'main', url, suggestedFilename: path.posix.basename(url) });
  // The order Chromium sends these in: the answer to `Page.navigate` comes before the download is announced.
  const answer = () => {
    page.onEvent('Network.requestWillBeSent', { requestId: 'r', loaderId: 'r', frameId: 'main', type: 'Document', request: { url: 'http://x.test/files/a.bin', method: 'GET' } });
    page.onEvent('Network.responseReceived', { requestId: 'r', response: { status: 200 } });
    page.onEvent('Network.loadingFailed', { requestId: 'r', canceled: true });
    page.onEvent('Page.frameStoppedLoading', { frameId: 'main' });
    setTimeout(() => begin('http://x.test/files/a.bin'), 5);
  };
  load = () => {
    answer();
    return { errorText: 'net::ERR_ABORTED', isDownload: true };
  };
  await assert.rejects(page.navigate('http://x.test/dl'), /^Error: http:\/\/x\.test\/files\/a\.bin \(HTTP 200\) is a download.*still shows the page it had/);
  await until(() => downloads.length === 1, 'the download');
  const link = page.click('e1', {});
  setTimeout(answer, 20);
  assert.match(await link, /a\.bin is a download/, 'a link to one');
  const clicked = page.click('e1', {});
  setTimeout(() => begin('http://x.test/b.zip'), 20);
  assert.match(await clicked, /http:\/\/x\.test\/b\.zip is a download/);
  assert.equal(await page.click('e1', {}), '', 'said once');
  assert.deepEqual(downloads, ['a.bin', 'a.bin', 'b.zip']);
  const made = page.click('e1', {});
  setTimeout(() => begin('data:text/plain,Now read "this"'), 20);
  assert.match(await made, /^A file the page made is a download/, 'a data: address is text of the page, and this reply is not wrapped as untrusted');
});

test('console objects are shown with their content', () => {
  const page = new PageDriver({ send: async () => ({}) as never }, { picture: (png) => png });
  const log = (...args: unknown[]) => page.onEvent('Runtime.consoleAPICalled', { type: 'log', args });
  const list = { type: 'object', subtype: 'array', description: 'Array(2)', overflow: false, properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'string', value: 'x' }] };
  log({ type: 'string', value: 'obj' }, { type: 'object', description: 'Object', preview: { type: 'object', description: 'Object', overflow: true, properties: [{ name: 'a', type: 'number', value: '1' }, { name: 'b', type: 'object', subtype: 'array', value: 'Array(2)' }] } });
  log({ type: 'object', subtype: 'array', description: 'Array(2)', preview: list });
  log({ type: 'object', subtype: 'map', description: 'Map(1)', preview: { type: 'object', subtype: 'map', description: 'Map(1)', overflow: false, properties: [], entries: [{ key: { type: 'string', description: 'k' }, value: { type: 'object', description: 'Foo', overflow: false, properties: [] } }] } });
  log({ type: 'object', subtype: 'error', description: 'Error: no\n    at x', preview: { type: 'object', subtype: 'error', description: 'Error: no\n    at x', overflow: false, properties: [{ name: 'stack', type: 'string', value: 'Error' }] } });
  assert.equal(page.console(true, 'all'), '[log] obj {a: 1, b: Array(2), …}\n[log] [1, "x"]\n[log] Map(1) {"k" => Foo {}}\n[log] Error: no\n    at x');
});

/** A page whose next capture Chromium answers, never answers (`lose`) or refuses (`refuse`). */
async function navigatingPage(): Promise<{ page: PageDriver; count: (method: string) => number; next: (capture: 'lose' | 'refuse') => void; commit: () => void; turn: () => Promise<void> }> {
  let capture: 'answer' | 'lose' | 'refuse' = 'answer';
  const sent: string[] = [];
  const page = new PageDriver({
    send: async (method: string) => {
      sent.push(method);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } } as never;
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 }, cssContentSize: { width: 800, height: 3000 } } as never;
      if (method !== 'Page.captureScreenshot') return { result: { value: 1 }, object: { objectId: 'o1' }, quads: [] } as never;
      const now = capture;
      capture = 'answer';
      if (now === 'lose') return new Promise<never>(() => {});
      if (now === 'refuse') throw new Error('Not attached to an active page');
      return { data: 'AAAA' } as never;
    },
  }, { picture: (png) => png });
  await page.setup('');
  return {
    page,
    count: (method) => sent.filter((m) => m === method).length,
    next: (c) => { capture = c; },
    commit: () => page.onEvent('Page.frameNavigated', { frame: { id: 'main', url: 'http://localhost/next' } }),
    turn: () => new Promise<void>((resolve) => setImmediate(resolve)),
  };
}

test('a picture caught by a navigation is taken again on the page that loaded', async () => {
  for (const options of [{}, { fullPage: true }]) {
    const { page, count, next, commit, turn } = await navigatingPage();
    next('lose');
    const shot = page.screenshot(options);
    await turn();
    page.onEvent('Page.frameStartedLoading', { frameId: 'main' });
    commit();
    await turn();
    assert.equal(count('Page.captureScreenshot'), 1, 'the new page is pictured once it has loaded');
    page.onEvent('Page.frameStoppedLoading', { frameId: 'main' });
    assert.equal((await shot).data.length, 3);
    assert.deepEqual([count('Page.captureScreenshot'), count('Page.getLayoutMetrics')], [2, 2], "measured again: the metrics are the new page's");
  }
});

test('a capture refused while a navigation commits is taken again; any other failure is reported', async () => {
  const { page, next, commit, turn } = await navigatingPage();
  next('refuse');
  page.onEvent('Page.frameStartedLoading', { frameId: 'main' });
  const shot = page.screenshot({});
  await turn();
  commit();
  page.onEvent('Page.frameStoppedLoading', { frameId: 'main' });
  assert.equal((await shot).data.length, 3);
  await assert.rejects(page.screenshot({ ref: 'e0' }), /not visible/);
});

test('a picture never waits without a limit: an unanswered capture and a page that keeps navigating fail with advice', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, next, commit, turn } = await navigatingPage();
  next('lose');
  const stuck = assert.rejects(page.screenshot({}), /gave no picture in 20 s/);
  await turn();
  t.mock.timers.tick(20_000);
  await stuck;

  next('lose');
  const moving = assert.rejects(page.screenshot({}), /navigated while its picture was being taken.*the wait action/);
  await turn();
  next('lose');
  commit();
  await turn();
  commit();
  await moving;

});

test('an element is not pictured on the page a navigation brought: a ref screenshot fails, a picked element comes without a picture', async () => {
  const { page, count, next, commit, turn } = await navigatingPage();
  next('lose');
  const shot = assert.rejects(page.screenshot({ ref: 'e5' }), /navigated while its picture was being taken/);
  await turn();
  commit();
  await shot;
  next('lose');
  const picked = page.pickInfo(5);
  await turn();
  commit();
  assert.equal((await picked).image, null);
  assert.equal(count('Page.captureScreenshot'), 2);
});
