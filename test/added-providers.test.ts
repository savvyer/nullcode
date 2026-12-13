import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ADDED_PROVIDERS_FILE, addedKeyEnv, LLAMA_CPP } from '../src/shared/api.ts';
import { cleanCompatible, cleanLlama, cleanSettings, compatibleConfig, hasUnloaded, llamaConfig, parseCompatibleList, parseLlamaList } from '../src/main/catalog/added.ts';
import { ModelCatalog } from '../src/main/catalog/catalog.ts';
import { SecretStore } from '../src/main/secrets.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { fakeCrypto } from './helpers/crypto.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-added-');
let server: FakeServer;
let harness: Harness;
const ID = 'custom-0a1b2c3d';

/** The shape a llama.cpp router (b12970) answers `/models` with, trimmed. */
const LLAMA_BODY = {
  object: 'list',
  data: [
    { id: 'qwen-text-288k', object: 'model', owned_by: 'llamacpp', status: { value: 'unloaded', args: ['llama', 'serve', '--ctx-size', '294912', '--reasoning-effort', 'low'] }, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, context_length: 1048576 },
    { id: 'qwen-vision', object: 'model', status: { value: 'loaded' }, meta: { n_ctx: 65536, n_ctx_train: 262144 }, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    { id: 'judge', object: 'model', status: { value: 'loaded' }, architecture: { input_modalities: ['text'], output_modalities: ['decisions'] } },
    { id: 'broken', object: 'model', status: { value: 'unloaded', failed: true } },
    { id: 'bare', object: 'model', status: { value: 'unloaded' } },
  ],
};

test('llama.cpp list: context from the load, then --ctx-size, then training; images; no decision-only or failed models', () => {
  const listed = parseLlamaList(LLAMA_BODY);
  assert.deepEqual(listed, [
    { id: 'qwen-text-288k', contextWindow: 294912 },
    { id: 'qwen-vision', contextWindow: 65536, image: true },
    { id: 'bare' },
  ]);
  assert.deepEqual(parseLlamaList(LLAMA_BODY, false).map((m) => m.id), ['qwen-vision'], 'without autoload only loaded models');
  assert.equal(hasUnloaded(LLAMA_BODY), true);
  const config = llamaConfig(cleanLlama({ baseUrl: 'http://192.168.1.5:9931/v1/' }), listed);
  assert.equal(config.baseUrl, 'http://192.168.1.5:9931/v1', 'the server address, then /v1 once');
  const text = config.models[0]!;
  assert.equal(text.reasoning, false, 'the server decides about thinking');
  assert.equal(text.maxTokens, 294912);
  assert.deepEqual(text.compat, { supportsStore: false, supportsReasoningEffort: false, supportsUsageInStreaming: true, supportsStrictMode: false, maxTokensField: 'max_tokens' });
  assert.equal(config.models[2]!.contextWindow, 128_000);
});

test('OpenAI-compatible list: reads the fields some servers add', () => {
  const listed = parseCompatibleList({
    data: [
      { id: 'gemini-4-carbon', context_length: 1000000, model_spec: { availableContextTokens: 1000000, maxCompletionTokens: 65536, capabilities: { supportsReasoning: true, reasoningEffortOptions: ['low', 'medium', 'high'], supportsVision: true } } },
      { id: 'meta-llama/Llama-4-Scout', object: 'model', max_model_len: 32768 },
      { id: 'qwen2.5-coder:7b', object: 'model', owned_by: 'library' },
      { id: 'has space', object: 'model' },
    ],
  });
  assert.deepEqual(listed, [
    { id: 'gemini-4-carbon', contextWindow: 1000000, maxTokens: 65536, reasoning: true, levels: ['low', 'medium', 'high'], image: true },
    { id: 'meta-llama/Llama-4-Scout', contextWindow: 32768 },
    { id: 'qwen2.5-coder:7b' },
  ]);
  assert.throws(() => parseCompatibleList({ models: [] }), /no data array/);
});

test('OpenAI-compatible config: the settings win over the list, unlisted models are added, compat merges per field', () => {
  const input = cleanCompatible({ name: ' Venice ', baseUrl: 'https://api.venice.ai/api/v1/' });
  assert.deepEqual(input, { name: 'Venice', baseUrl: 'https://api.venice.ai/api/v1' });
  const settings = cleanSettings({
    compat: { maxTokensField: 'max_tokens', thinkingFormat: 'openai' },
    models: {
      'gemini-4-carbon': { maxTokens: 8192, cost: { input: 5 } },
      'extra-model': { reasoning: true, thinkingLevelMap: { off: 'none', high: 'high', max: null }, compat: { thinkingFormat: 'qwen' }, samplingParams: { top_k: 20 } },
    },
  });
  const config = compatibleConfig({ ...input, settings }, [{ id: 'gemini-4-carbon', contextWindow: 1000000, maxTokens: 65536, reasoning: true, levels: ['low', 'medium', 'high'] }]);
  const [gemini, extra] = config.models;
  assert.equal(gemini?.maxTokens, 8192);
  assert.equal(gemini?.contextWindow, 1000000);
  assert.deepEqual(gemini?.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null }, 'the listed levels');
  assert.deepEqual(gemini?.compat, { maxTokensField: 'max_tokens', thinkingFormat: 'openai' });
  assert.deepEqual(gemini?.cost, { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 }, 'pi needs every rate');
  assert.equal(extra?.id, 'extra-model');
  assert.equal(extra?.reasoning, true);
  assert.deepEqual(extra?.thinkingLevelMap, { off: 'none', high: 'high', max: null });
  assert.equal(extra?.maxTokens, 16_384);
  assert.equal(extra?.contextWindow, 128_000);
  assert.deepEqual(extra?.compat, { maxTokensField: 'max_tokens', thinkingFormat: 'qwen' });
  assert.deepEqual(extra?.['samplingParams'], { top_k: 20 });
  const lowered = compatibleConfig({ ...input, settings: cleanSettings({ models: { 'gemini-4-carbon': { contextWindow: 32768 } } }) }, [{ id: 'gemini-4-carbon', contextWindow: 1000000, maxTokens: 65536 }]);
  assert.equal(lowered.models[0]?.maxTokens, 32768, 'a lowered context bounds the listed reply limit');
});

test('what the user enters is checked: addresses and settings, with the place of the mistake', () => {
  const base = { name: 'x', baseUrl: 'http://localhost:11434/v1' };
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'http://user:pass@host/v1' }), /no user, password/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'http://host/v1?key=1' }), /no user, password, query/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'file:///etc' }), /http/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'localhost:8080' }), /http/);
  assert.throws(() => cleanCompatible({ ...base, name: '  ' }), /name/);
  assert.equal(cleanLlama({ baseUrl: 'http://127.0.0.1:9931' }).baseUrl, 'http://127.0.0.1:9931');

  assert.throws(() => cleanSettings([]), /must be an object/);
  assert.throws(() => cleanSettings({ model: {} }), /"model" is not a setting/);
  assert.throws(() => cleanSettings({ models: { 'a b': {} } }), /models\["a b"\]: not a model id/);
  assert.throws(() => cleanSettings({ models: { m: { headers: { authorization: 'x' } } } }), /models\.m\.headers: not a model field/);
  assert.throws(() => cleanSettings({ models: { m: { baseUrl: 'http://x' } } }), /not a model field/);
  assert.throws(() => cleanSettings({ models: { 'qwen:7b': { maxTokens: 0 } } }), /models\["qwen:7b"\]\.maxTokens must be a whole number/);
  assert.throws(() => cleanSettings({ models: { m: { reasoning: 'yes' } } }), /true or false/);
  assert.throws(() => cleanSettings({ models: { m: { thinkingLevelMap: { turbo: 'x' } } } }), /unknown level/);
  assert.throws(() => cleanSettings({ models: { m: { input: ['image'] } } }), /\["text"\]/);
  assert.throws(() => cleanSettings({ compat: 'qwen' }), /compat must be an object/);
  assert.throws(() => cleanSettings({ models: { m: { cost: { tiers: 'cheap' } } } }), /tiers must be a list/);
  assert.throws(() => cleanSettings({ models: { m: { cost: { tiers: [{ inputTokensAbove: 200000, input: 1 }] } } } }), /tiers\[0\]\.output must be a price/);
  assert.doesNotThrow(() => cleanSettings({ models: { m: { cost: { input: 1, tiers: [{ inputTokensAbove: 200000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 }] } } } }));
  assert.deepEqual(cleanSettings({}), {});
});

test('added providers: keys are optional, stored like the others, and reach pi in their own variables', async () => {
  const store = new SecretStore(path.join(tmp, 'secrets.json'), fakeCrypto());
  await store.load();
  assert.equal(store.hasKey(ID), true, 'an added provider needs no key');
  assert.equal(store.hasKey(LLAMA_CPP), true);
  await store.set(ID, 'venice-key-12345678');
  await store.set(LLAMA_CPP, 'llama-secret-0000');
  await assert.rejects(store.set('custom-xyz', 'whatever-123456'), /unknown provider/);
  assert.deepEqual((await store.status()).added[ID]?.last4, '5678');
  assert.equal(addedKeyEnv(ID), 'NULLCODE_KEY_0A1B2C3D');
  assert.equal(addedKeyEnv(LLAMA_CPP), 'NULLCODE_KEY_LLAMA_CPP');
  assert.deepEqual(await store.envKeys(), { NULLCODE_KEY_0A1B2C3D: 'venice-key-12345678', NULLCODE_KEY_LLAMA_CPP: 'llama-secret-0000' });
  assert.equal(await store.addedKey(ID), 'venice-key-12345678');
  const events: number[] = [];
  store.on('changed', () => events.push(1));
  await store.remove('custom-ffffffff');
  assert.deepEqual(events, [], 'removing a key that is not there changes nothing, so no pi restarts');
  const reloaded = new SecretStore(path.join(tmp, 'secrets.json'), fakeCrypto());
  await reloaded.load();
  assert.equal(await reloaded.addedKey(LLAMA_CPP), 'llama-secret-0000');
});

test('catalog: saving fetches the list with the key, writes the file pi reads, and survives a restart', async () => {
  const dir = path.join(tmp, 'catalog');
  await mkdir(dir);
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>)['authorization'] });
    if (url.startsWith('http://down.test')) throw new TypeError('fetch failed');
    if (url.includes('opencode.ai')) throw new TypeError('offline');
    if (url.endsWith('/props')) return new Response(JSON.stringify({ role: 'router', models_autoload: true }), { status: 200 });
    const body = url.includes(':9931') ? LLAMA_BODY : { data: [{ id: 'served-model', context_length: 32768 }] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const options = { cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'pi', 'models.json'), builtinsDir: null, fetch, keyOf: async (id: string) => (id === ID ? 'sk-added-1' : null) };
  const catalog = new ModelCatalog(options);
  await catalog.init();
  const changes: string[] = [];
  catalog.on('modelsJsonChanged', () => changes.push('changed'));

  await catalog.saveLlama(catalog.prepareLlama({ baseUrl: 'http://192.168.1.5:9931' }));
  assert.deepEqual(calls.slice(-2).map((c) => c.url), ['http://192.168.1.5:9931/models', 'http://192.168.1.5:9931/props'], 'unloaded models: ask whether the router loads them');
  assert.ok(catalog.find(`${LLAMA_CPP}/bare`), 'it does, so they are offered');
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen-vision`)?.contextWindow, 65536);
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen-vision`)?.free, false, 'an unknown price is not free');

  const prepared = catalog.prepareCompatible({ name: 'Mine', baseUrl: 'http://127.0.0.1:8000/v1' });
  assert.match(prepared.id, /^custom-[0-9a-f]{8}$/);
  assert.throws(() => catalog.prepareCompatible(prepared.input, 'custom-ffffffff'), /unknown provider/);
  // A fixed id instead of the random one, for the key lookup.
  await catalog.saveCompatible(ID, prepared.input);
  assert.equal(catalog.prepareCompatible(prepared.input, ID).id, ID);
  await catalog.setCompatibleSettings(ID, { models: { 'served-model': { reasoning: true }, 'typed-one': {} } });
  await assert.rejects(catalog.setCompatibleSettings(ID, { models: { m: { apiKey: 'x' } } }), /not a model field/);
  assert.deepEqual(calls.at(-1), { url: 'http://127.0.0.1:8000/v1/models', auth: 'Bearer sk-added-1' });
  assert.equal(catalog.find(`${ID}/served-model`)?.reasoning, true);
  assert.equal(catalog.find(`${ID}/served-model`)?.contextWindow, 32768, 'the listed context stays');
  assert.equal(catalog.find(`${ID}/typed-one`)?.contextWindow, 128_000);
  assert.deepEqual(changes, ['changed', 'changed', 'changed']);

  const written = JSON.parse(await readFile(path.join(dir, 'pi', ADDED_PROVIDERS_FILE), 'utf8'));
  assert.deepEqual(Object.keys(written), [LLAMA_CPP, ID]);
  assert.equal(written[ID].baseUrl, 'http://127.0.0.1:8000/v1');
  assert.doesNotMatch(JSON.stringify(written), /sk-added/, 'no key in a file');
  const modelsJson = JSON.parse(await readFile(options.modelsJsonFile, 'utf8'));
  assert.deepEqual(Object.keys(modelsJson.providers), ['opencode-go'], 'models.json keeps only OpenCode Go');

  await catalog.saveCompatible(ID, { ...prepared.input, baseUrl: 'http://down.test/v1' });
  assert.equal(catalog.state.compatible[0]?.error?.code, 'network');
  assert.ok(catalog.find(`${ID}/typed-one`), 'models named in the settings stay without a list');
  assert.equal(catalog.find(`${ID}/served-model`)?.contextWindow, 128_000, 'a new address drops the old list');
  assert.equal(catalog.state.compatible[0]?.settings.models?.['served-model']?.['reasoning'], true, 'and keeps the settings');

  const restarted = new ModelCatalog(options);
  assert.equal(await restarted.init(), false, 'the same files');
  assert.equal(restarted.state.llama?.baseUrl, 'http://192.168.1.5:9931');
  assert.ok(restarted.find(`${LLAMA_CPP}/qwen-text-288k`), 'the last list is kept');

  const stored = JSON.parse(await readFile(options.addedFile, 'utf8'));
  stored.compatible[0].settings = { models: { m: { headers: {} } } };
  stored.compatible[0].listed = ['broken', { id: 'kept' }];
  await writeFile(options.addedFile, JSON.stringify(stored));
  const repaired = new ModelCatalog(options);
  await repaired.init();
  assert.deepEqual(repaired.state.compatible[0]?.settings, {}, 'settings a check rejects are dropped, the provider stays');
  assert.deepEqual(repaired.state.models.filter((m) => m.provider === ID).map((m) => m.id), ['kept'], 'broken list entries are dropped');

  await restarted.removeCompatible(ID);
  await restarted.removeLlama();
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'pi', ADDED_PROVIDERS_FILE), 'utf8')), {});
  assert.equal(restarted.find(`${LLAMA_CPP}/qwen-vision`), undefined);
});

test('pi answers with an added provider, with its key or without one', async () => {
  let key: string | null = null;
  server = await startFakeOpenAI((_req, out) => out.text('done'));
  harness = await startHarness({ root: path.join(tmp, 'pi'), modelsJson: fakeModelsJson(server.url), apiKey: () => null, moreKeys: () => (key ? { [addedKeyEnv(ID)]: key } : {}) });
  const input = cleanCompatible({ name: 'Local', baseUrl: server.url });
  const settings = cleanSettings({ compat: { supportsStore: false, maxTokensField: 'max_tokens' }, models: { 'local-model': {} } });
  await writeFile(path.join(harness.paths.agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [ID]: compatibleConfig({ ...input, settings }, []) }));
  await harness.settings.update({ defaultModel: `${ID}/local-model`, defaultEffort: 'off' });
  const project = path.join(tmp, 'project');
  await mkdir(project);

  const turn = async (): Promise<string | undefined> => {
    const before = server.requests.length;
    const { sessionId } = await harness.service.create(project);
    await harness.service.prompt(sessionId, 'hi', []);
    await until(() => server.requests.length > before && harness.service.status(sessionId) === 'idle', 'the reply');
    const request = server.requests.at(-1)!;
    assert.equal(request.model, 'local-model');
    return request.authorization;
  };
  assert.equal(await turn(), 'Bearer local', 'a placeholder without a key');
  key = 'sk-local-$secret!';
  assert.equal(await turn(), 'Bearer sk-local-$secret!', 'the key as is, never read as $ENV or !command');
});

test('runtime-env takes every added key variable out of the environment, also a stray one', async () => {
  const { default: runtimeEnv } = await import('../pi-package/extensions/runtime-env.ts');
  const agentDir = path.join(tmp, 'runtime-env');
  await mkdir(agentDir);
  await writeFile(path.join(agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [ID]: { name: 'x', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', models: [] } }));
  const saved = { ...process.env };
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  process.env[addedKeyEnv(ID)] = 'listed-key';
  process.env['NULLCODE_KEY_FFFFFFFF'] = 'stray-key';
  const registered: Record<string, { apiKey?: string }> = {};
  try {
    runtimeEnv({ registerProvider: (id: string, config: { apiKey?: string }) => { registered[id] = config; } } as never);
    assert.equal(process.env[addedKeyEnv(ID)], undefined);
    assert.equal(process.env['NULLCODE_KEY_FFFFFFFF'], undefined, 'a key whose provider is not listed leaves too');
    assert.equal(registered[ID]?.apiKey, 'listed-key');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
