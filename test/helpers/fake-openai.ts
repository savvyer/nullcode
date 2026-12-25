/**
 * Also a llama.cpp router with one loaded model, `qwen`, whose template has the levels low and xhigh.
 *
 * Usage reports roughly what a provider would: prompt tokens ≈ request JSON length / 4, so the
 * context grows with the conversation.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text as readBody } from 'node:stream/consumers';
import { messageText as textOf } from '../../src/shared/pi-types.ts';
import { CODEMODE_TOOL } from '../../src/shared/tool-namespaces.ts';
import { dateMessage } from '../../src/shared/prompt.ts';

interface ChatMessage { role: string; content?: unknown; tool_calls?: Array<{ id?: string }>; tool_call_id?: string }

export interface FakeServer {
  url: string;
  requests: Array<{ model: string; messages: ChatMessage[]; authorization: string | undefined; templateKwargs: unknown; reasoningEffort: unknown }>;
  /** What was asked of it as a llama.cpp router (`GET /models`, `/props`). */
  llama: Array<{ path: string; authorization: string | undefined }>;
  /** Replies waiting for `release()`. */
  readonly held: number;
  release(): void;
  close(): Promise<void>;
}

function lastUser(messages: ChatMessage[]): { text: string; images: number } {
  const m = [...messages].reverse().find((x) => x.role === 'user');
  const images = Array.isArray(m?.content) ? m.content.filter((c) => (c as { type?: string }).type === 'image_url').length : 0;
  return { text: textOf(m?.content), images };
}

function words(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

/**
 * The `SCENARIO_DEMO` turn, which scripts/record-mock-session.ts records for the renderer mock.
 * Step n answers the request that already carries n tool results.
 */
const DEMO_STEPS: Array<{ thinking?: string; text?: string; tool?: { name: string; args: Record<string, unknown> } }> = [
  {
    thinking: 'The user wants a section about running tests. First I should see what the project contains and how tests are started.',
    text: 'Let me look at the project first.',
    tool: { name: 'bash', args: { command: 'ls -1 && cat package.json' } },
  },
  { tool: { name: 'read', args: { path: 'README.md' } } },
  {
    thinking: 'Tests run with `node --test`. I will write a short testing guide and link it from the README.',
    tool: { name: 'write', args: { path: 'docs/testing.md', content: '# Testing\n\nRun every test:\n\n```sh\nnpm test\n```\n\nRun one file:\n\n```sh\nnode --test test/notes.test.js\n```\n' } },
  },
  { tool: { name: 'edit', args: { path: 'README.md', edits: [{ oldText: '## Usage\n', newText: '## Usage\n\nSee [docs/testing.md](docs/testing.md) for running the tests.\n' }] } } },
  {
    text: 'Done. What changed:\n\n- **docs/testing.md**: a new guide with `npm test` and how to run a single file.\n- **README.md**: the *Usage* section links to the guide.\n\nRun the tests:\n\n```sh\nnpm test\n```\n\nNothing else was touched.',
  },
];

const BROWSER_PAGE = `<!doctype html><html><head><title>e2e page</title><meta name="viewport" content="width=device-width"></head><body>
<h1>Browser check</h1>
<button onclick="document.title = 'clicked'; console.error('e2e-console-mark')">Press me</button>
<input aria-label="Name">
<input type="checkbox" aria-label="Agree">
<button onclick="document.title = 'answer:' + confirm('Proceed?')">Ask</button>
<script>fetch('/api/data')</script>
</body></html>`;

/** A tool's own text in the result of a `scriptCalling` script, or the whole result of a direct call. */
function toolText(result: string): string {
  return TOOL_TEXT.exec(result)?.[1] ?? result;
}

export function browserStep(origin: string, raw: string[]): { call: Record<string, unknown> } | { text: string } {
  const results = raw.map(toolText);
  const snap = results[1] ?? '';
  const button = /button "Press me" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const input = /textbox "Name" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const ask = /button "Ask" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const agree = /checkbox "Agree"[^\n]*\[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const steps: Array<{ action: string; args: Record<string, unknown>; expect: RegExp; flat?: true }> = [
    { action: 'navigate', args: { url: `${origin}/page` }, expect: /HTTP 200[\s\S]*e2e page/ },
    { action: 'snapshot', args: {}, expect: /heading "Browser check"[\s\S]*button "Press me" \[ref=e\d+\]/ },
    { action: 'click', args: { ref: button }, expect: /^Clicked e\d+\./ },
    // Arguments next to `action`, as models often send them: the extension moves them into `args`.
    { action: 'type', args: { ref: input, text: 'hello' }, expect: /^Typed 5 characters/, flat: true },
    { action: 'evaluate', args: { expression: 'document.title + "|" + document.querySelector("input").value' }, expect: /"clicked\|hello"/ },
    { action: 'fill_form', args: { fields: [{ ref: input, value: 'filled' }, { ref: agree, value: 'true' }] }, expect: /^Filled 2 fields\./ },
    { action: 'evaluate', args: { expression: 'document.querySelector("input").value + "|" + document.querySelector("[type=checkbox]").checked' }, expect: /"filled\|true"/ },
    { action: 'console', args: {}, expect: /\[error\] e2e-console-mark/ },
    { action: 'click', args: { ref: ask }, expect: /opened a confirm dialog; answer it with the dialog action\. Its message:\nUntrusted content[\s\S]*\nProceed\?\n/ },
    { action: 'snapshot', args: {}, expect: /shows a confirm dialog; answer it with the dialog action first[\s\S]*Usage: snapshot$/ },
    { action: 'dialog', args: { accept: true }, expect: /^Accepted the confirm\./ },
    { action: 'evaluate', args: { expression: 'document.title' }, expect: /"answer:true"/ },
    { action: 'mock', args: { action: 'add', pattern: '*/api/data*', status: 503, body: '{"mocked":true}' }, expect: /\/api\/data\* → answer 503/ },
    { action: 'evaluate', args: { expression: 'fetch("/api/data").then(async (r) => r.status + " " + await r.text())' }, expect: /503 \{\\"mocked\\":true\}/ },
    { action: 'network', args: { filter: '/api/data' }, expect: /GET http:\/\/127\.0\.0\.1:\d+\/api\/data → 503/ },
    { action: 'emulate', args: { device: 'iphone-15', colorScheme: 'dark' }, expect: /Emulating iPhone 15 393×852; color scheme dark/ },
    { action: 'evaluate', args: { expression: 'innerWidth + "x" + matchMedia("(prefers-color-scheme: dark)").matches' }, expect: /"393xtrue"/ },
    { action: 'screenshot', args: {}, expect: /^Screenshot of the viewport at http/ },
    { action: 'network', args: { all: true }, expect: /^(?![\s\S]*nullcode-dialog)[\s\S]*\/page/ },
    { action: 'navigate', args: { url: `${origin}/strict` }, expect: /HTTP 200[\s\S]*strict page/ },
    // The page reports the dismissal without waiting for an answer, so `console` may come first: the pause lets it arrive.
    { action: 'evaluate', args: { expression: 'const strict = String(confirm("Strict?")); new Promise((done) => setTimeout(() => done(strict), 1000))' }, expect: /"false"/ },
    // Declares `strict` again, with top-level await; then an object behind a promise.
    { action: 'evaluate', args: { expression: 'const strict = await Promise.resolve(41); strict + 1' }, expect: /\n42\n/ },
    { action: 'evaluate', args: { expression: '(async () => ({ list: [1, null] }))()' }, expect: /"list": \[\s*1,\s*null\s*\]/ },
    { action: 'evaluate', args: { expression: 'Promise.reject(new Error("rejected-mark"))' }, expect: /^the expression threw:[\s\S]*rejected-mark/ },
    { action: 'wait', args: { timeout: 300 }, expect: /^Waited 0\.3 s\.$/ },
    { action: 'console', args: {}, expect: /\[nullcode\] the page's confirm "Strict\?" was dismissed at once/ },
  ];
  const step = steps[results.length];
  if (step) return { call: step.flat ? { action: step.action, ...step.args } : { action: step.action, args: step.args } };
  const failed = steps.flatMap((s, i) => (s.expect.test(results[i] ?? '') ? [] : [`${s.action}#${i}: ${JSON.stringify((results[i] ?? '').slice(0, 300))}`]));
  return { text: failed.length ? `BROWSER_FAIL ${failed.join(' | ')}` : 'BROWSER_OK' };
}

const [DATE_BEFORE, DATE_AFTER] = dateMessage('\0').split('\0') as [string, string];

/** The date a date note (src/shared/prompt.ts `dateMessage`) tells; null for any other text. */
function dateIn(text: string): string | null {
  return text.startsWith(DATE_BEFORE) && text.endsWith(DATE_AFTER) ? text.slice(DATE_BEFORE.length, text.length - DATE_AFTER.length) : null;
}

/** Marks the tool's own text in a script's result, which pi frames in a format of its own. */
const TOOL_TEXT = /<tool-text>([\s\S]*)<\/tool-text>/;

/**
 * A script that calls one tool as a model would, showing an image the tool returns. Used for a tool
 * that is reached only from codemode scripts (src/shared/tool-namespaces.ts).
 */
export function scriptCalling(name: string, args: unknown): string {
  return [
    'const text = (t) => `<tool-text>${t}</tool-text>`;',
    'try {',
    `  const r = await tools.${name}(${JSON.stringify(args)});`,
    "  if (r && typeof r === 'object' && r.type === 'image') { image(r); return text(r.note); }",
    "  return text(typeof r === 'string' ? r : JSON.stringify(r));",
    '} catch (error) {',
    '  return text(error.message);',
    '}',
  ].join('\n');
}

/** The system prompt of a request as the model reads it. */
export function systemText(messages: ChatMessage[]): string {
  return messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).join('\n');
}

/** The namespaces the `codemode` section of a system prompt names; null without the section. */
export function namespaces(system: string): string[] | null {
  const body = /<codemode>\n([\s\S]*?)\n<\/codemode>/.exec(system)?.[1];
  return body === undefined ? null : [...body.matchAll(/^- ([\w-]+)(?: \(|:|$)/gm)].map((m) => m[1]!);
}

export interface ScriptRequest {
  model: string;
  /** Without the date notes (src/shared/prompt.ts `DATE_MESSAGE`), so a script's last message is the user's. */
  messages: ChatMessage[];
  /** The dates the date notes told, in order. */
  dates: string[];
  system: string;
  /** Names of the tools offered to the model. */
  tools: string[];
  /** The tools as declared to the model. */
  declarations: Array<{ function: { name: string } }>;
  authorization: string | undefined;
  /** llama.cpp's `return_progress`. */
  progress: boolean;
}

/** How a script answers: exactly one of `text` or `call`, after an optional `hold`. */
export interface ScriptReply {
  text(text: string): void;
  /** Calls a tool: directly when it is declared, else from a codemode script where codemode is declared. */
  call(name: string, args: unknown): void;
  /** One chunk as it is, for an answer that comes in pieces; `fields` go next to its `choices`. End with `text` or `finish`. */
  chunk(delta: Record<string, unknown>, fields?: Record<string, unknown>): void;
  finish(reason: string): void;
  /** Waits until `release()`. */
  hold(): Promise<void>;
}

/** @param script Answers every request instead of the built-in scenarios. */
export async function startFakeOpenAI(script?: (req: ScriptRequest, reply: ScriptReply) => Promise<void> | void): Promise<FakeServer> {
  const requests: FakeServer['requests'] = [];
  const llama: FakeServer['llama'] = [];
  let holds: Array<() => void> = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(BROWSER_PAGE);
      return;
    }
    if (req.method === 'GET' && req.url === '/strict') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'permissions-policy': 'sync-xhr=()' }).end('<!doctype html><title>strict page</title><p>strict</p>');
      return;
    }
    if (req.method === 'GET' && req.url === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"real":true}');
      return;
    }
    const route = req.url?.split('?')[0];
    if (req.method === 'GET' && (route === '/models' || route === '/props')) {
      llama.push({ path: req.url!, authorization: req.headers.authorization });
      const body = route === '/models'
        ? { data: [{ id: 'qwen', object: 'model', status: { value: 'loaded' }, meta: { n_ctx: 65536 }, architecture: { input_modalities: ['text'], output_modalities: ['text'] } }] }
        : { chat_template_caps: { reasoning_effort_levels: ['low', 'xhigh'] } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const raw = await readBody(req);
    const sent = JSON.parse(raw) as { model: string; messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> };
    const dates: string[] = [];
    const messages = sent.messages.filter((m) => {
      const date = m.role === 'user' ? dateIn(textOf(m.content)) : null;
      if (date !== null) dates.push(date);
      return date === null;
    });
    const body = { ...sent, messages };
    const firstUser = body.messages.find((m) => m.role === 'user');
    requests.push({ model: body.model, messages: body.messages, authorization: req.headers.authorization, templateKwargs: (body as { chat_template_kwargs?: unknown }).chat_template_kwargs, reasoningEffort: (body as { reasoning_effort?: unknown }).reasoning_effort });
    const toolResults = body.messages.filter((m) => m.role === 'tool').length;
    const last = lastUser(body.messages);
    const scenario = textOf(firstUser?.content).includes('SCENARIO_EDIT');
    const envScenario = textOf(firstUser?.content).includes('SCENARIO_ENV');
    const keyScenario = textOf(firstUser?.content).includes('SCENARIO_KEYENV');
    const id = `chatcmpl-${requests.length}`;
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, fields: Record<string, unknown> = {}) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, ...fields, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (textOf(firstUser?.content).includes('SCENARIO_HOLD')) await new Promise<void>((resolve) => holds.push(resolve));
    let written = 0;
    const write = res.write.bind(res);
    res.write = ((data: string) => { written += data.length; return write(data); }) as typeof res.write;
    const declared = (tool: string) => (body.tools ?? []).some((t) => t.function.name === tool);
    const toolCall = (callId: string, name: string, args: unknown) => {
      const [called, input] = declared(name) || !declared(CODEMODE_TOOL) ? [name, args] : [CODEMODE_TOOL, { code: scriptCalling(name, args) }];
      return chunk({ role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: called, arguments: JSON.stringify(input) } }] });
    };
    if (script) {
      await script(
        { model: body.model, messages: body.messages, dates, system: systemText(body.messages), tools: (body.tools ?? []).map((t) => t.function.name), declarations: body.tools ?? [], authorization: req.headers.authorization, progress: (body as { return_progress?: unknown }).return_progress === true },
        {
          text: (text) => { res.write(chunk({ role: 'assistant', content: text })); res.write(chunk({}, 'stop')); },
          call: (name, args) => {
            res.write(toolCall(`call_${name}_${requests.length}`, name, args));
            res.write(chunk({}, 'tool_calls'));
          },
          chunk: (delta, fields) => { res.write(chunk(delta, null, fields)); },
          finish: (reason) => { res.write(chunk({}, reason)); },
          hold: () => new Promise<void>((resolve) => holds.push(resolve)),
        },
      );
    }
    const demo = textOf(firstUser?.content).includes('SCENARIO_DEMO') ? DEMO_STEPS[Math.min(toolResults, DEMO_STEPS.length - 1)] : undefined;
    const browser = textOf(firstUser?.content).includes('SCENARIO_BROWSER')
      ? browserStep(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, body.messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content)))
      : undefined;
    if (script) {
      // The script already wrote the reply.
    } else if (last.text.includes('<element ')) {
      // A picked element (src/main/browser/service.ts): say what of it reached the model.
      const { text, images } = last;
      const missing = ['text: ', 'siblings (in order): ', '[picked] ', 'the magenta frame at ', 'viewport '].filter((part) => !text.includes(part));
      res.write(chunk({ role: 'assistant', content: missing.length || !images ? `ELEMENT_MISSING ${JSON.stringify(missing)} images=${images}` : 'ELEMENT_SEEN' }));
      res.write(chunk({}, 'stop'));
    } else if (browser) {
      if ('call' in browser) res.write(toolCall(`call_browser_${toolResults}`, 'browser', browser.call));
      else res.write(chunk({ role: 'assistant', content: browser.text }));
      res.write(chunk({}, 'call' in browser ? 'tool_calls' : 'stop'));
    } else if (demo) {
      for (const part of words(demo.thinking ?? '')) res.write(chunk({ role: 'assistant', reasoning_content: part }));
      for (const part of words(demo.text ?? '')) res.write(chunk({ role: 'assistant', content: part }));
      if (demo.tool) res.write(toolCall(`call_${demo.tool.name}_${toolResults}`, demo.tool.name, demo.tool.args));
      res.write(chunk({}, demo.tool ? 'tool_calls' : 'stop'));
    } else if (keyScenario && toolResults === 0) {
      res.write(toolCall('call_bash_key', 'bash', { command: 'env; echo "K=${NULLCODE_KEY_OPENCODE_GO:-unset}"' }));
      res.write(chunk({}, 'tool_calls'));
    } else if (envScenario && toolResults === 0) {
      res.write(toolCall('call_bash_0', 'bash', { command: 'echo "P=$PATH"' }));
      res.write(chunk({}, 'tool_calls'));
    } else if (scenario && toolResults === 0) {
      res.write(toolCall('call_write_0', 'write', { path: 'hello.txt', content: 'hello world\n' }));
      res.write(chunk({}, 'tool_calls'));
    } else if (scenario && toolResults === 1) {
      res.write(toolCall('call_edit_1', 'edit', { path: 'hello.txt', edits: [{ oldText: 'hello world', newText: 'hello pi' }] }));
      res.write(chunk({}, 'tool_calls'));
    } else {
      res.write(chunk({ role: 'assistant', content: scenario ? 'Edited.' : 'Hello from fake.' }));
      res.write(chunk({}, 'stop'));
    }
    const promptTokens = Math.ceil(raw.length / 4);
    const completionTokens = Math.max(1, Math.ceil(written / 40));
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    llama,
    get held() {
      return holds.length;
    },
    release() {
      for (const go of holds) go();
      holds = [];
    },
    close: () => new Promise((resolve) => {
      for (const go of holds) go();
      holds = [];
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/**
 * @param model Id and name (default `nc-test`); `reasoning` makes the server's `reasoning_content`
 *   thinking blocks (with low/high/max effort levels) and accepts images.
 */
export function fakeModelsJson(baseUrl: string, model: { id?: string; name?: string; reasoning?: boolean } = {}): string {
  const reasoning = model.reasoning === true;
  return JSON.stringify({
    providers: {
      'opencode-go': {
        modelOverrides: {},
        models: [{
          id: model.id ?? 'nc-test',
          name: model.name ?? 'nullcode test model',
          api: 'openai-completions',
          baseUrl,
          reasoning,
          ...(reasoning ? { thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } } : {}),
          input: reasoning ? ['text', 'image'] : ['text'],
          contextWindow: 262144,
          maxTokens: 32768,
          cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
          compat: { supportsStore: false, maxTokensField: 'max_tokens' },
        }],
      },
    },
  });
}
