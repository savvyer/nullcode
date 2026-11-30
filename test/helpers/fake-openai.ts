/**
 * A local OpenAI chat-completions server for driving the real pi in tests (no network, no key).
 * Answers every POST /v1/chat/completions with a streamed reply chosen from the conversation:
 * - a user message containing `SCENARIO_EDIT`: a `write` call, then an `edit` call, then text;
 * - a user message containing `SCENARIO_ENV`: a `bash` call printing the tool environment, then text;
 * - a user message containing `SCENARIO_KEYENV`: a `bash` call running `env` and printing `OPENCODE_API_KEY`, then text;
 * - a user message containing `SCENARIO_HOLD`: the reply waits until `release()` (a long turn);
 * - a last user message with an `<element>` block: `ELEMENT_SEEN` when its text, siblings, facts
 *   and picture all arrived, else `ELEMENT_MISSING` with what did not;
 * - a user message containing `SCENARIO_BROWSER`: `browser_*` calls against `GET /page` of this
 *   server (`browserStep`), then `BROWSER_OK`, or `BROWSER_FAIL` with what did not match;
 * - anything else: a short text reply.
 * A `script` replaces these scenarios (test/subagents.test.ts).
 * Title requests of pi-extensions/titles.ts (system prompt `TITLE_SYSTEM_PROMPT`) are answered with
 * `Title: <the message's first three words>` and recorded in `titles`, not in `requests`, so they
 * never reach a script or count as a turn's request.
 * Usage reports roughly what a provider would: prompt tokens ≈ request JSON length / 4, so the
 * context grows with the conversation.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { text as readBody } from 'node:stream/consumers';
import { messageText as textOf } from '../../src/shared/pi-types.ts';
import { TITLE_SYSTEM_PROMPT } from '../../src/shared/titles.ts';

interface ChatMessage { role: string; content?: unknown; tool_calls?: unknown[] }

export interface FakeServer {
  url: string;
  /** Request bodies in arrival order, with the request's `Authorization` header. */
  requests: Array<{ model: string; messages: ChatMessage[]; authorization: string | undefined }>;
  /** Title requests: the text of their user message, in arrival order. */
  titles: string[];
  /** Replies waiting for `release()`. */
  readonly held: number;
  /** Lets every held reply continue. */
  release(): void;
  close(): Promise<void>;
}

/** The last user message: its text and how many images it carries. */
function lastUser(messages: ChatMessage[]): { text: string; images: number } {
  const m = [...messages].reverse().find((x) => x.role === 'user');
  const images = Array.isArray(m?.content) ? m.content.filter((c) => (c as { type?: string }).type === 'image_url').length : 0;
  return { text: textOf(m?.content), images };
}

/** Splits text into word-sized stream deltas. */
function words(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

/**
 * Steps of the `SCENARIO_DEMO` turn (scripts/record-mock-session.ts records it for the renderer
 * mock): thinking, a bash call, a read, a write, an edit, then a Markdown answer. Step n answers
 * the request that already carries n tool results.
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

/** The test page of `SCENARIO_BROWSER`, and the API it calls. */
const BROWSER_PAGE = `<!doctype html><html><head><title>e2e page</title><meta name="viewport" content="width=device-width"></head><body>
<h1>Browser check</h1>
<button onclick="document.title = 'clicked'; console.error('e2e-console-mark')">Press me</button>
<input aria-label="Name">
<input type="checkbox" aria-label="Agree">
<button onclick="document.title = 'answer:' + confirm('Proceed?')">Ask</button>
<script>fetch('/api/data')</script>
</body></html>`;

/**
 * The next step of `SCENARIO_BROWSER` from the tool results so far: a call, or the final text with
 * every expectation checked.
 * @param origin This server's origin.
 * @param results Text of the tool results in order.
 */
export function browserStep(origin: string, results: string[]): { tool: string; args: Record<string, unknown> } | { text: string } {
  const snap = results[1] ?? '';
  const button = /button "Press me" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const input = /textbox "Name" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const ask = /button "Ask" \[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const agree = /checkbox "Agree"[^\n]*\[ref=(e\d+)\]/.exec(snap)?.[1] ?? 'e0';
  const steps: Array<{ tool: string; args: Record<string, unknown>; expect: RegExp }> = [
    { tool: 'browser_navigate', args: { url: `${origin}/page` }, expect: /HTTP 200[\s\S]*e2e page/ },
    { tool: 'browser_snapshot', args: {}, expect: /heading "Browser check"[\s\S]*button "Press me" \[ref=e\d+\]/ },
    { tool: 'browser_click', args: { ref: button }, expect: /^Clicked e\d+\./ },
    { tool: 'browser_type', args: { ref: input, text: 'hello' }, expect: /^Typed 5 characters/ },
    { tool: 'browser_evaluate', args: { expression: 'document.title + "|" + document.querySelector("input").value' }, expect: /"clicked\|hello"/ },
    { tool: 'browser_fill_form', args: { fields: [{ ref: input, value: 'filled' }, { ref: agree, value: 'true' }] }, expect: /^Filled 2 fields\./ },
    { tool: 'browser_evaluate', args: { expression: 'document.querySelector("input").value + "|" + document.querySelector("[type=checkbox]").checked' }, expect: /"filled\|true"/ },
    { tool: 'browser_console', args: {}, expect: /\[error\] e2e-console-mark/ },
    { tool: 'browser_click', args: { ref: ask }, expect: /opened a confirm dialog; answer it with browser_dialog\. Its message:\nUntrusted content[\s\S]*\nProceed\?\n/ },
    { tool: 'browser_snapshot', args: {}, expect: /shows a confirm dialog[\s\S]*browser_dialog/ },
    { tool: 'browser_dialog', args: { accept: true }, expect: /^Accepted the confirm\./ },
    { tool: 'browser_evaluate', args: { expression: 'document.title' }, expect: /"answer:true"/ },
    { tool: 'browser_mock', args: { action: 'add', pattern: '*/api/data*', status: 503, body: '{"mocked":true}' }, expect: /\/api\/data\* → answer 503/ },
    { tool: 'browser_evaluate', args: { expression: 'fetch("/api/data").then(async (r) => r.status + " " + await r.text())' }, expect: /503 \{\\"mocked\\":true\}/ },
    { tool: 'browser_network', args: { filter: '/api/data' }, expect: /GET http:\/\/127\.0\.0\.1:\d+\/api\/data → 503/ },
    { tool: 'browser_emulate', args: { device: 'iphone-15', colorScheme: 'dark' }, expect: /Emulating iPhone 15 393×852; color scheme dark/ },
    { tool: 'browser_evaluate', args: { expression: 'innerWidth + "x" + matchMedia("(prefers-color-scheme: dark)").matches' }, expect: /"393xtrue"/ },
    { tool: 'browser_screenshot', args: {}, expect: /^Screenshot of the viewport at http/ },
    { tool: 'browser_network', args: { all: true }, expect: /^(?![\s\S]*nullcode-dialog)[\s\S]*\/page/ },
    { tool: 'browser_navigate', args: { url: `${origin}/strict` }, expect: /HTTP 200[\s\S]*strict page/ },
    { tool: 'browser_evaluate', args: { expression: 'String(confirm("Strict?"))' }, expect: /"false"/ },
    { tool: 'browser_console', args: {}, expect: /\[nullcode\] the page's confirm "Strict\?" was dismissed at once/ },
  ];
  const step = steps[results.length];
  if (step) return { tool: step.tool, args: step.args };
  const failed = steps.flatMap((s, i) => (s.expect.test(results[i] ?? '') ? [] : [`${s.tool}#${i}: ${JSON.stringify((results[i] ?? '').slice(0, 300))}`]));
  return { text: failed.length ? `BROWSER_FAIL ${failed.join(' | ')}` : 'BROWSER_OK' };
}

/** A request as a script sees it. */
export interface ScriptRequest {
  model: string;
  messages: ChatMessage[];
  /** Names of the tools offered to the model. */
  tools: string[];
  authorization: string | undefined;
}

/** How a script answers: exactly one of `text` or `call`, after an optional `hold`. */
export interface ScriptReply {
  text(text: string): void;
  call(name: string, args: unknown): void;
  /** Waits until `release()`. */
  hold(): Promise<void>;
}

/**
 * Starts the server on 127.0.0.1 with a random port.
 * @param script Answers every request instead of the built-in scenarios.
 */
export async function startFakeOpenAI(script?: (req: ScriptRequest, reply: ScriptReply) => Promise<void> | void): Promise<FakeServer> {
  const requests: FakeServer['requests'] = [];
  const titles: string[] = [];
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
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const raw = await readBody(req);
    const body = JSON.parse(raw) as { model: string; messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> };
    const title = body.messages.some((m) => (m.role === 'system' || m.role === 'developer') && textOf(m.content) === TITLE_SYSTEM_PROMPT);
    const firstUser = body.messages.find((m) => m.role === 'user');
    if (title) titles.push(textOf(firstUser?.content));
    else requests.push({ model: body.model, messages: body.messages, authorization: req.headers.authorization });
    const toolResults = body.messages.filter((m) => m.role === 'tool').length;
    const last = lastUser(body.messages);
    const scenario = textOf(firstUser?.content).includes('SCENARIO_EDIT');
    const envScenario = textOf(firstUser?.content).includes('SCENARIO_ENV');
    const keyScenario = textOf(firstUser?.content).includes('SCENARIO_KEYENV');
    const id = `chatcmpl-${requests.length}`;
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (!title && textOf(firstUser?.content).includes('SCENARIO_HOLD')) await new Promise<void>((resolve) => holds.push(resolve));
    let written = 0;
    const write = res.write.bind(res);
    res.write = ((data: string) => { written += data.length; return write(data); }) as typeof res.write;
    const toolCall = (callId: string, name: string, args: unknown) =>
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    if (title) {
      const opening = textOf(firstUser?.content).replace(/<\/?message>/g, ' ').trim().split(/\s+/).slice(0, 3).join(' ');
      res.write(chunk({ role: 'assistant', content: `Title: ${opening}.` }));
      res.write(chunk({}, 'stop'));
    } else if (script) {
      await script(
        { model: body.model, messages: body.messages, tools: (body.tools ?? []).map((t) => t.function.name), authorization: req.headers.authorization },
        {
          text: (text) => { res.write(chunk({ role: 'assistant', content: text })); res.write(chunk({}, 'stop')); },
          call: (name, args) => { res.write(toolCall(`call_${name}_${requests.length}`, name, args)); res.write(chunk({}, 'tool_calls')); },
          hold: () => new Promise<void>((resolve) => holds.push(resolve)),
        },
      );
    }
    const demo = textOf(firstUser?.content).includes('SCENARIO_DEMO') ? DEMO_STEPS[Math.min(toolResults, DEMO_STEPS.length - 1)] : undefined;
    const browser = textOf(firstUser?.content).includes('SCENARIO_BROWSER')
      ? browserStep(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, body.messages.filter((m) => m.role === 'tool').map((m) => textOf(m.content)))
      : undefined;
    if (title || script) {
      // Answered above.
    } else if (last.text.includes('<element ')) {
      // A picked element (src/main/browser/service.ts): say what of it reached the model.
      const { text, images } = last;
      const missing = ['text: ', 'siblings (in order): ', '[picked] ', 'the magenta frame at ', 'viewport '].filter((part) => !text.includes(part));
      res.write(chunk({ role: 'assistant', content: missing.length || !images ? `ELEMENT_MISSING ${JSON.stringify(missing)} images=${images}` : 'ELEMENT_SEEN' }));
      res.write(chunk({}, 'stop'));
    } else if (browser) {
      if ('tool' in browser) res.write(toolCall(`call_${browser.tool}_${toolResults}`, browser.tool, browser.args));
      else res.write(chunk({ role: 'assistant', content: browser.text }));
      res.write(chunk({}, 'tool' in browser ? 'tool_calls' : 'stop'));
    } else if (demo) {
      for (const part of words(demo.thinking ?? '')) res.write(chunk({ role: 'assistant', reasoning_content: part }));
      for (const part of words(demo.text ?? '')) res.write(chunk({ role: 'assistant', content: part }));
      if (demo.tool) res.write(toolCall(`call_${demo.tool.name}_${toolResults}`, demo.tool.name, demo.tool.args));
      res.write(chunk({}, demo.tool ? 'tool_calls' : 'stop'));
    } else if (keyScenario && toolResults === 0) {
      res.write(toolCall('call_bash_key', 'bash', { command: 'env; echo "K=${OPENCODE_API_KEY:-unset}"' }));
      res.write(chunk({}, 'tool_calls'));
    } else if (envScenario && toolResults === 0) {
      res.write(toolCall('call_bash_0', 'bash', { command: 'echo "E=${ELECTRON_RUN_AS_NODE:-unset} P=$PATH"' }));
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
    titles,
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
 * models.json content that adds one fake model to the opencode-go provider.
 * @param baseUrl The fake server's URL.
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
