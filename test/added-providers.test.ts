import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ADDED_PROVIDERS_FILE, addedKeyEnv, LLAMA_CPP } from '../src/shared/api.ts';
import { cleanCompatible, cleanLlama, compatibleConfig, llamaConfig, parseCompatibleList, parseLlamaList } from '../src/main/catalog/added.ts';
import { ModelCatalog } from '../src/main/catalog/catalog.ts';
import { SecretStore, type SecretCrypto } from '../src/main/secrets.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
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

test('OpenAI-compatible config: hand-set values win, typed models are added, compat merges per field', () => {
  const input = cleanCompatible({
    name: ' Venice ',
    baseUrl: 'https://api.venice.ai/api/v1/',
    models: ['extra-model', ' extra-model '],
    settings: {
      'gemini-4-carbon': { maxTokens: 8192, levels: ['high', 'low'] },
      'extra-model': { reasoning: true, extra: { compat: { thinkingFormat: 'qwen' }, samplingParams: { top_k: 20 } } },
    },
    compat: { maxTokensField: 'max_tokens', thinkingFormat: 'openai' },
  });
  assert.equal(input.name, 'Venice');
  assert.equal(input.baseUrl, 'https://api.venice.ai/api/v1');
  assert.deepEqual(input.models, ['extra-model']);
  const config = compatibleConfig(input, [{ id: 'gemini-4-carbon', contextWindow: 1000000, maxTokens: 65536, reasoning: true, levels: ['low', 'medium', 'high'] }]);
  const [gemini, extra] = config.models;
  assert.equal(gemini?.maxTokens, 8192);
  assert.equal(gemini?.contextWindow, 1000000);
  assert.deepEqual(gemini?.thinkingLevelMap, { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null });
  assert.deepEqual(gemini?.compat, { maxTokensField: 'max_tokens', thinkingFormat: 'openai' });
  assert.equal(extra?.reasoning, true);
  assert.equal(extra?.thinkingLevelMap, undefined, 'no levels set: pi\'s defaults');
  assert.equal(extra?.maxTokens, 16_384);
  assert.deepEqual(extra?.compat, { maxTokensField: 'max_tokens', thinkingFormat: 'qwen' });
  assert.deepEqual(extra?.['samplingParams'], { top_k: 20 });
});

test('what the user enters is checked: addresses, model ids, extra fields', () => {
  const base = { name: 'x', baseUrl: 'http://localhost:11434/v1', models: [], settings: {}, compat: {} };
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'http://user:pass@host/v1' }), /no user, password/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'http://host/v1?key=1' }), /no user, password, query/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'file:///etc' }), /http/);
  assert.throws(() => cleanCompatible({ ...base, baseUrl: 'localhost:8080' }), /http/);
  assert.throws(() => cleanCompatible({ ...base, name: '  ' }), /name/);
  assert.throws(() => cleanCompatible({ ...base, models: ['a b'] }), /model id/);
  assert.throws(() => cleanCompatible({ ...base, settings: { m: { extra: { headers: { authorization: 'x' } } } } }), /"headers" cannot be set/);
  assert.throws(() => cleanCompatible({ ...base, settings: { m: { extra: { compat: 'qwen' } } } }), /JSON object/);
  assert.throws(() => cleanCompatible({ ...base, settings: { m: { maxTokens: 0 } } }), /whole number/);
  assert.deepEqual(cleanCompatible({ ...base, settings: { m: {} } }).settings, {}, 'empty settings are dropped');
  assert.equal(cleanLlama({ baseUrl: 'http://127.0.0.1:9931' }).baseUrl, 'http://127.0.0.1:9931');
});

function fakeCrypto(): SecretCrypto {
  return {
    isEncryptionAvailable: async () => true,
    encryptString: async (plain) => Buffer.from([...Buffer.from(plain)].map((b) => b ^ 0x5a)),
    decryptString: async (enc) => ({ result: Buffer.from([...enc].map((b) => b ^ 0x5a)).toString(), shouldReEncrypt: false }),
    backend: () => 'keychain',
  };
}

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
    const body = url.includes(':9931') ? LLAMA_BODY : { data: [{ id: 'served-model', context_length: 32768 }] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const options = { cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'pi', 'models.json'), builtinsDir: null, fetch, keyOf: async (id: string) => (id === ID ? 'sk-added-1' : null) };
  const catalog = new ModelCatalog(options);
  await catalog.init();
  const changes: string[] = [];
  catalog.on('modelsJsonChanged', () => changes.push('changed'));

  await catalog.saveLlama(catalog.prepareLlama({ baseUrl: 'http://192.168.1.5:9931' }));
  assert.deepEqual(calls.at(-1), { url: 'http://192.168.1.5:9931/models', auth: undefined });
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen-vision`)?.contextWindow, 65536);
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen-vision`)?.free, false, 'an unknown price is not free');

  const prepared = catalog.prepareCompatible({ name: 'Mine', baseUrl: 'http://127.0.0.1:8000/v1', models: ['typed-one'], settings: { 'served-model': { reasoning: true } }, compat: {} });
  assert.match(prepared.id, /^custom-[0-9a-f]{8}$/);
  assert.throws(() => catalog.prepareCompatible(prepared.input, 'custom-ffffffff'), /unknown provider/);
  // A fixed id instead of the random one, for the key lookup.
  await catalog.saveCompatible(ID, prepared.input);
  assert.equal(catalog.prepareCompatible(prepared.input, ID).id, ID);
  assert.deepEqual(calls.at(-1), { url: 'http://127.0.0.1:8000/v1/models', auth: 'Bearer sk-added-1' });
  assert.equal(catalog.find(`${ID}/served-model`)?.reasoning, true);
  assert.equal(catalog.find(`${ID}/typed-one`)?.contextWindow, 128_000);
  assert.deepEqual(changes, ['changed', 'changed']);

  const written = JSON.parse(await readFile(path.join(dir, 'pi', ADDED_PROVIDERS_FILE), 'utf8'));
  assert.deepEqual(Object.keys(written), [LLAMA_CPP, ID]);
  assert.equal(written[ID].baseUrl, 'http://127.0.0.1:8000/v1');
  assert.doesNotMatch(JSON.stringify(written), /sk-added/, 'no key in a file');
  const modelsJson = JSON.parse(await readFile(options.modelsJsonFile, 'utf8'));
  assert.deepEqual(Object.keys(modelsJson.providers), ['opencode-go'], 'models.json keeps only OpenCode Go');

  await catalog.saveCompatible(ID, { ...prepared.input, baseUrl: 'http://down.test/v1' });
  assert.equal(catalog.state.compatible[0]?.error?.code, 'network');
  assert.ok(catalog.find(`${ID}/typed-one`), 'typed models stay without a list');
  assert.equal(catalog.find(`${ID}/served-model`), undefined, 'a new address drops the old list');

  const restarted = new ModelCatalog(options);
  assert.equal(await restarted.init(), false, 'the same files');
  assert.equal(restarted.state.llama?.baseUrl, 'http://192.168.1.5:9931');
  assert.ok(restarted.find(`${LLAMA_CPP}/qwen-text-288k`), 'the last list is kept');

  await restarted.removeCompatible(ID);
  await restarted.removeLlama();
  assert.deepEqual(JSON.parse(await readFile(path.join(dir, 'pi', ADDED_PROVIDERS_FILE), 'utf8')), {});
  assert.equal(restarted.find(`${LLAMA_CPP}/qwen-vision`), undefined);
});

test('pi answers with an added provider, with its key or without one', async () => {
  let key: string | null = null;
  server = await startFakeOpenAI((_req, out) => out.text('done'));
  harness = await startHarness({ root: path.join(tmp, 'pi'), modelsJson: fakeModelsJson(server.url), apiKey: () => null, moreKeys: () => (key ? { [addedKeyEnv(ID)]: key } : {}) });
  const input = cleanCompatible({ name: 'Local', baseUrl: server.url, models: ['local-model'], settings: {}, compat: { supportsStore: false, maxTokensField: 'max_tokens' } });
  await writeFile(path.join(harness.paths.agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [ID]: compatibleConfig(input, []) }));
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
