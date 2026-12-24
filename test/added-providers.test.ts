import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ADDED_PROVIDERS_FILE, KEY_ENV_PREFIX, KEY_OWNERS, keyEnv, LLAMA_CPP, storedKeyEnv } from '../src/shared/api.ts';
import { cleanCompatible, cleanLlama, cleanSettings, compatibleConfig, llamaModels, parseCompatibleList, skippedModels } from '../src/main/catalog/added.ts';
import { llamaLister } from '../src/main/catalog/llama.ts';
import { appResources } from '../src/main/paths.ts';
import { PiHost } from '../src/main/pi/host.ts';
import { buildListerArgs, buildPiEnv } from '../src/main/pi/launch.ts';
import { LLAMA_MODELS_COMMAND } from '../src/shared/llama.ts';
import { supportedLevels } from '../src/main/catalog/map.ts';
import { ModelCatalog } from '../src/main/catalog/catalog.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { SecretStore } from '../src/main/secrets.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { nodeLauncher, startHarness, type Harness } from './helpers/harness.ts';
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

test('OpenAI-compatible list: reads the fields some servers add', () => {
  const body = {
    data: [
      { id: 'gemini-4-carbon', context_length: 1000000, model_spec: { availableContextTokens: 1000000, maxCompletionTokens: 65536, capabilities: { supportsReasoning: true, reasoningEffortOptions: ['low', 'medium', 'high'], supportsVision: true } } },
      { id: 'meta-llama/Llama-4-Scout', object: 'model', max_model_len: 32768 },
      { id: 'qwen2.5-coder:7b', object: 'model', owned_by: 'library' },
      { id: '/models/My Model.gguf', object: 'model' },
      { id: 'line\nbreak', object: 'model' },
      { object: 'model' },
    ],
  };
  const listed = parseCompatibleList(body);
  assert.equal(skippedModels(body), 2);
  assert.deepEqual(listed, [
    { id: 'gemini-4-carbon', contextWindow: 1000000, maxTokens: 65536, reasoning: true, levels: ['low', 'medium', 'high'], image: true },
    { id: 'meta-llama/Llama-4-Scout', contextWindow: 32768 },
    { id: 'qwen2.5-coder:7b' },
    { id: '/models/My Model.gguf' },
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
  assert.throws(() => cleanSettings({ models: { 'a b ': {} } }), /models\["a b "\]: not a model id/);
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
  assert.equal(storedKeyEnv(ID), 'NULLCODE_KEY_0A1B2C3D');
  assert.equal(storedKeyEnv(LLAMA_CPP), 'NULLCODE_KEY_LLAMA_CPP');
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
    const body = { data: [{ id: 'served-model', context_length: 32768 }, { id: '' }] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const asked: string[] = [];
  const listLlama = async (address: string) => {
    asked.push(address);
    if (address.includes('down.test')) throw new Error('fetch failed');
    return [piModel(address, 'qwen', { reasoning: true, thinkingLevelMap: { minimal: null, medium: null, high: null } }), { id: 'no fields' }];
  };
  const options = { cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'pi', 'models.json'), builtinsDir: null, fetch, keyOf: async (id: string) => (id === ID ? 'sk-added-1' : null), listLlama };
  const catalog = new ModelCatalog(options);
  await catalog.init();
  const changes: string[] = [];
  catalog.on('modelsJsonChanged', () => changes.push('changed'));

  await catalog.saveLlama(catalog.prepareLlama({ baseUrl: 'http://192.168.1.5:9931' }));
  assert.deepEqual(asked, ['http://192.168.1.5:9931'], 'pi lists llama.cpp');
  assert.deepEqual(catalog.state.models.filter((m) => m.provider === LLAMA_CPP).map((m) => m.id), ['qwen'], 'entries without the picker\'s fields are dropped');
  assert.deepEqual(catalog.find(`${LLAMA_CPP}/qwen`)?.effortLevels, ['off', 'low']);
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen`)?.contextWindow, 65536);
  assert.equal(catalog.find(`${LLAMA_CPP}/qwen`)?.free, false, 'an unknown price is not free');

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
  assert.equal(catalog.state.compatible[0]?.skipped, 1, 'the settings tell of models left out');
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
  assert.ok(restarted.find(`${LLAMA_CPP}/qwen`), 'the last list is kept');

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
  assert.equal(restarted.find(`${LLAMA_CPP}/qwen`), undefined);
});

/** A model as pi lists it, with what the picker reads. */
const piModel = (address: string, id: string, over: Record<string, unknown> = {}) => ({ id, name: id, api: 'openai-completions', baseUrl: `${address}/v1`, reasoning: false, input: ['text'], contextWindow: 65536, maxTokens: 65536, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...over });

test('choosing a llama.cpp model with unknown thinking levels has pi load it, then reads the list', async () => {
  const dir = path.join(tmp, 'load');
  await mkdir(dir);
  const asked: Array<string | undefined> = [];
  let loaded = false;
  const listLlama = async (address: string, _key: string | null, load?: string) => {
    asked.push(load);
    if (load === 'broken') throw new Error('broken did not load');
    if (load === 'qwen') loaded = true;
    return [piModel(address, 'qwen', { reasoning: loaded }), piModel(address, 'broken')];
  };
  const catalog = new ModelCatalog({ cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'pi', 'models.json'), builtinsDir: null, fetch: async () => new Response('{}'), listLlama });
  await catalog.init();
  await catalog.saveLlama(catalog.prepareLlama({ baseUrl: 'http://127.0.0.1:9931' }));
  let restarts = 0;
  catalog.on('modelsJsonChanged', () => restarts++);

  const state = await catalog.loadLlama('qwen');
  assert.deepEqual([asked, restarts, state.models.find((m) => m.id === 'qwen')?.effortLevels.length !== 1], [[undefined, 'qwen'], 1, true], 'loaded, listed; pi restarts with its levels');
  await catalog.loadLlama('qwen');
  assert.equal(asked.length, 2, 'known levels: nothing to load');
  await assert.rejects(catalog.loadLlama('broken'), /broken did not load/);
  await assert.rejects(catalog.loadLlama('missing'), /unknown llama.cpp model/);
  await Promise.all([catalog.refreshLlama(), catalog.refreshLlama(), catalog.refreshLlama()]);
  assert.equal(asked.length, 5, 'calls during a fetch share one more');
});

test('pi answers with an added provider, with its key or without one', async () => {
  let key: string | null = null;
  server = await startFakeOpenAI((_req, out) => out.text('done'));
  harness = await startHarness({ root: path.join(tmp, 'pi'), modelsJson: fakeModelsJson(server.url), apiKey: () => null, moreKeys: () => (key ? { [storedKeyEnv(ID)]: key } : {}) });
  // Every character an id of a local server may bring, and an ending that reads as an effort level.
  const oddId = '/models\\My Model@q4.gguf:high';
  const input = cleanCompatible({ name: 'Local', baseUrl: server.url });
  const settings = cleanSettings({ compat: { supportsStore: false, maxTokensField: 'max_tokens' }, models: { 'local-model': {}, [oddId]: {} } });
  await writeFile(path.join(harness.paths.agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [ID]: compatibleConfig({ ...input, settings }, []) }));
  await harness.settings.update({ defaultModel: `${ID}/local-model`, defaultEffort: 'off' });
  const project = path.join(tmp, 'project');
  await mkdir(project);

  const turn = async (model = 'local-model'): Promise<string | undefined> => {
    const before = server.requests.length;
    const { sessionId } = await harness.service.create(project);
    await harness.service.prompt(sessionId, 'hi', []);
    await until(() => server.requests.length > before && harness.service.status(sessionId) === 'idle', 'the reply');
    const request = server.requests.at(-1)!;
    assert.equal(request.model, model);
    return request.authorization;
  };
  assert.equal(await turn(), 'Bearer local', 'a placeholder without a key');
  key = 'sk-local-$secret!';
  assert.equal(await turn(), 'Bearer sk-local-$secret!', 'the key as is, never read as $ENV or !command');
  await harness.settings.update({ defaultModel: `${ID}/${oddId}` });
  await turn(oddId);
});

test('llama.cpp is pi\'s own provider: it lists the models and answers, with the saved key or without one, subagents too', async () => {
  const router = await startFakeOpenAI((req, out) => {
    const last = req.messages.at(-1);
    if (last?.role === 'user' && messageText(last.content) === 'SPAWN') out.call('subagent', { prompt: 'CHILD look', background: false });
    else out.text('done');
  });
  const url = router.url.replace(/\/v1$/, '');
  let key: string | null = null;
  const project = path.join(tmp, 'llama-project');
  await mkdir(project);
  const root = path.join(tmp, 'llama');
  const llama = await startHarness({ root, modelsJson: fakeModelsJson(router.url), apiKey: () => null, moreKeys: (): Record<string, string> => (key ? { [storedKeyEnv(LLAMA_CPP)]: key } : {}) });
  try {
    const { piEntry, piPackage } = appResources({ outDir: path.join(root, 'out'), resourcesDir: path.join(root, 'resources') });
    const list = llamaLister({
      launch: nodeLauncher(process.execPath),
      piEntry,
      piPackage,
      env: { base: { PATH: process.env['PATH'] ?? '', HOME: root }, agentDir: llama.paths.agentDir, sessionsDir: llama.paths.sessionsDir, worktreesDir: llama.paths.worktreesDir, platform: process.platform },
    });
    for (const [saved, sent] of [['sk-llama-$x!', 'Bearer sk-llama-$x!'], [null, 'Bearer local']] as const) {
      key = saved;
      router.requests.length = 0;
      router.llama.length = 0;
      const models = llamaModels(await list(url, saved));
      assert.deepEqual(supportedLevels(models[0]!), ['off', 'low', 'xhigh'], 'the levels of the chat template');
      await writeFile(path.join(llama.paths.agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [LLAMA_CPP]: { baseUrl: url } }));
      await llama.settings.update({ defaultModel: `${LLAMA_CPP}/qwen`, defaultEffort: 'xhigh' });
      const { sessionId } = await llama.service.create(project);
      await llama.service.prompt(sessionId, 'SPAWN', []);
      // The script that starts the subagent, the subagent's own request, then the caller's reply.
      await until(() => router.requests.length >= 3 && llama.service.status(sessionId) === 'idle', 'the llama.cpp replies, a subagent\'s among them');
      assert.ok(router.requests.some((r) => r.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('CHILD look'))), 'the subagent reaches the server');
      for (const request of router.requests) assert.deepEqual(request.templateKwargs, { enable_thinking: true, reasoning_effort: 'xhigh' });
      assert.deepEqual([...new Set([...router.llama, ...router.requests].map((c) => c.authorization))], [sent], 'the key on every request');
      assert.ok(!(await llama.service.commands(sessionId)).some((c) => c.name === 'llama'), 'pi\'s terminal command is not offered');
    }
    router.requests.length = 0;
    await llama.settings.update({ defaultEffort: 'off' });
    const { sessionId } = await llama.service.create(project);
    await llama.service.prompt(sessionId, 'SPAWN', []);
    await until(() => router.requests.length >= 3 && llama.service.status(sessionId) === 'idle', 'the replies with thinking off');
    for (const request of router.requests) {
      assert.deepEqual([request.templateKwargs, request.reasoningEffort], [{ enable_thinking: false }, 'none'], 'off also against a server preset, subagents too');
    }
    await assert.rejects(list('http://127.0.0.1:1', null), 'a server that does not answer is an error, not an empty list');

    // pi drops a fetch that another refresh overtakes, without saying so. Registering a provider
    // starts such a refresh, here while the first `/models` request is out.
    const supersede = path.join(root, 'supersede.js');
    await writeFile(supersede, `export default (pi) => pi.registerCommand('supersede', { handler: async (_args, ctx) => { pi.registerProvider({ ...ctx.modelRegistry.getProvider('${LLAMA_CPP}') }); } });`);
    const host = new PiHost({ launch: nodeLauncher(process.execPath) });
    let fetches = 0;
    const slow = createServer((req, res) => {
      const models = req.url!.startsWith('/models');
      if (models && ++fetches === 1) void host.processes[0]!.request('prompt', { message: '/supersede' });
      setTimeout(() => res.end(JSON.stringify(models ? { data: [{ id: 'qwen', status: { value: 'loaded' }, architecture: {} }] } : {})), 200);
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const env = buildPiEnv({ base: { PATH: process.env['PATH'] ?? '', HOME: root }, agentDir: llama.paths.agentDir, sessionsDir: llama.paths.sessionsDir, worktreesDir: llama.paths.worktreesDir, platform: process.platform, binDir: null, apiKeys: {}, subagentDepth: 0, web: false });
    env['LLAMA_BASE_URL'] = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    try {
      const started = await host.start({ entry: piEntry, args: [...buildListerArgs({ sessionDir: llama.paths.sessionsDir, piPackage }), '-e', supersede], env, cwd: llama.paths.agentDir });
      assert.ok(started.ok);
      const reply = await started.value.callExtension(`/${LLAMA_MODELS_COMMAND}`);
      assert.ok(reply.ok);
      assert.deepEqual((JSON.parse(reply.value) as { models: Array<{ id: string }> }).models.map((m) => m.id), ['qwen'], 'not an empty list');
      // A registration overtakes at once and again with its own refresh, which reads models.json first: on a slow machine that one hits the second fetch.
      assert.ok(fetches === 2 || fetches === 3, `fetched again: ${fetches} fetches`);
    } finally {
      await host.stopAll();
      slow.closeAllConnections();
      slow.close();
    }

    // A model is loaded in the router before the list, which then has its levels.
    const status: Record<string, { value: string; failed?: boolean; exit_code?: number }> = { qwen: { value: 'unloaded' }, broken: { value: 'unloaded' } };
    const posts: string[] = [];
    const router2 = createServer((req, res) => {
      const route = req.url!.split('?')[0];
      if (req.method === 'POST' && route === '/models/load') {
        let body = '';
        req.on('data', (chunk: Buffer) => (body += chunk));
        req.on('end', () => {
          const { model } = JSON.parse(body) as { model: string };
          posts.push(`${model} ${req.headers.authorization}`);
          status[model] = { value: 'loading' };
          setTimeout(() => (status[model] = model === 'broken' ? { value: 'unloaded', failed: true, exit_code: 1 } : { value: 'loaded' }), 300);
          res.end('{"success":true}');
        });
        return;
      }
      if (route === '/models') return res.end(JSON.stringify({ data: Object.entries(status).map(([id, s]) => ({ id, status: s, architecture: {} })) }));
      if (route === '/props') return res.end(JSON.stringify(req.url!.includes('model=') ? { chat_template_caps: { reasoning_effort_levels: ['low', 'high'] } } : { models_autoload: true }));
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => router2.listen(0, '127.0.0.1', resolve));
    try {
      const address = `http://127.0.0.1:${(router2.address() as AddressInfo).port}`;
      assert.deepEqual(supportedLevels(llamaModels(await list(address, 'sk-load')).find((m) => m.id === 'qwen')!), ['off'], 'unloaded: unknown');
      const models = llamaModels(await list(address, 'sk-load', 'qwen'));
      assert.deepEqual([posts, supportedLevels(models.find((m) => m.id === 'qwen')!)], [['qwen Bearer sk-load'], ['off', 'low', 'high']]);
      await list(address, 'sk-load', 'qwen');
      assert.equal(posts.length, 1, 'loaded already: no load');
      await assert.rejects(list(address, null, 'broken'), /broken did not load \(exit code 1\)/);
    } finally {
      router2.close();
    }
    for (const file of ['auth.json', 'models-store.json']) assert.doesNotMatch(await readFile(path.join(llama.paths.agentDir, file), 'utf8').catch(() => ''), /sk-llama/, 'no key in a file');
  } finally {
    await llama.close();
    await router.close();
  }
});

test('runtime-env takes every added key variable out of the environment, also a stray one', async () => {
  const { default: runtimeEnv } = await import('../pi-package/extensions/runtime-env.ts');
  const agentDir = path.join(tmp, 'runtime-env');
  await mkdir(agentDir);
  await writeFile(path.join(agentDir, ADDED_PROVIDERS_FILE), JSON.stringify({ [ID]: { name: 'x', baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', models: [] } }));
  const saved = { ...process.env };
  process.env['PI_CODING_AGENT_DIR'] = agentDir;
  process.env[storedKeyEnv(ID)] = 'listed-key';
  process.env['NULLCODE_KEY_FFFFFFFF'] = 'stray-key';
  const registered: Record<string, { apiKey?: string }> = {};
  try {
    runtimeEnv({ registerProvider: (id: string, config: { apiKey?: string }) => { registered[id] = config; } } as never);
    assert.equal(process.env[storedKeyEnv(ID)], undefined);
    assert.equal(process.env['NULLCODE_KEY_FFFFFFFF'], undefined, 'a key whose provider is not listed leaves too');
    assert.equal(registered[ID]?.apiKey, 'listed-key');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('every saved key has a variable of its own', () => {
  const variables = [...KEY_OWNERS.map((p) => p.id), LLAMA_CPP, 'custom-0a1b2c3d'].map((id) => keyEnv(id));
  assert.equal(new Set(variables).size, variables.length);
  assert.ok(variables.every((v) => v?.startsWith(KEY_ENV_PREFIX)));
  assert.equal(keyEnv('opencode'), null, 'Zen uses the OpenCode Go key');
});
