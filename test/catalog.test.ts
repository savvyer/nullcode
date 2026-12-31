/**
 * Model catalog mapping, checked on a saved copy of the live OpenCode list
 * (test/fixtures/opencode-go-models.json, fetched 2026-12-09) against pi's bundled models.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ModelCatalog } from '../src/main/catalog/catalog.ts';
import { buildCatalog, mapCost, mapModel, parseBuiltins, supportedLevels, type OpenCodeModel, type PiModelEntry } from '../src/main/catalog/map.ts';
import { findPackageFile, resolvePiEntry } from '../src/main/paths.ts';
import { MODEL_REF, modelRef, OPENCODE_GO, parseModelRef, PI_KEY_VARIABLES, PROVIDERS, UNSUPPORTED_PROVIDERS } from '../src/shared/api.ts';
import { tempDir } from './helpers/temp.ts';

const PI_DIR = path.resolve(path.dirname(resolvePiEntry()), '..', '..');
const BUILTINS_FILE = findPackageFile(PI_DIR, '@earendil-works/pi-ai', 'dist/providers/data/opencode-go.json');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'opencode-go-models.json');

let list: OpenCodeModel[] = [];
let builtins = new Map<string, PiModelEntry>();
const tmp = await tempDir('nullcode-catalog-');

before(async () => {
  assert.ok(BUILTINS_FILE, 'pi-ai opencode-go data not found');
  list = (JSON.parse(await readFile(FIXTURE, 'utf8')) as { data: OpenCodeModel[] }).data;
  builtins = parseBuiltins(JSON.parse(await readFile(BUILTINS_FILE, 'utf8')));
});

test('base URLs must be https; loopback http only when the e2e mode allows it', () => {
  const kimi = list.find((m) => m.id === 'kimi-k3.1-pro')!;
  const at = (url: string) => ({ ...kimi, api: { 'chat-completions': { base_url: url } } }) as typeof kimi;
  assert.equal(mapModel(at('http://127.0.0.1:4000/v1')), null);
  assert.equal(mapModel(at('http://example.com/v1'), { allowLoopbackHttp: true }), null);
  assert.equal(mapModel(at('http://127.0.0.1.evil.com/v1'), { allowLoopbackHttp: true }), null);
  assert.equal(mapModel(at('http://127.0.0.1:4000/v1'), { allowLoopbackHttp: true })?.baseUrl, 'http://127.0.0.1:4000/v1');
});

test('only chat models with a known API are kept', () => {
  const kept = list.map((m) => mapModel(m)).filter((m) => m !== null);
  assert.ok(kept.length >= 25);
  for (const entry of list) {
    if (entry.type !== 'chat') assert.equal(mapModel(entry), null, entry.id);
  }
  assert.ok(kept.some((m) => m.id === 'kimi-k3.1-pro'));
});

test('API and base URL match pi built-ins for every built-in id, including messages and interactions', () => {
  let compared = 0;
  const apis = new Set<string>();
  for (const entry of list) {
    const mapped = mapModel(entry);
    const builtin = mapped && builtins.get(mapped.id);
    if (!mapped || !builtin) continue;
    compared++;
    apis.add(mapped.api);
    // pi serves minimax-m4 over messages, the list recommends chat completions; pi's choice stays.
    if (mapped.id !== 'minimax-m4') {
      assert.equal(mapped.api, builtin.api, `${mapped.id} api`);
      assert.equal(mapped.baseUrl, builtin.baseUrl, `${mapped.id} baseUrl`);
    }
    assert.equal(mapped.reasoning, builtin.reasoning, `${mapped.id} reasoning`);
    assert.deepEqual(mapped.input, builtin.input, `${mapped.id} input`);
  }
  assert.ok(compared >= 25, `compared ${compared}`);
  assert.deepEqual([...apis].sort(), ['anthropic-messages', 'google-generative-ai', 'openai-completions', 'openai-responses']);
});

test('costs and tiers match pi built-ins', () => {
  let same = 0;
  for (const entry of list) {
    const mapped = mapModel(entry);
    const builtin = mapped && builtins.get(mapped.id);
    if (!mapped || !builtin) continue;
    assert.deepEqual(mapped.cost, builtin.cost, `${mapped.id} cost`);
    same++;
  }
  assert.ok(same >= 25);
  assert.deepEqual(mapCost({ text: { input: { price: 0.1, cache: { read: 0.01, write: 0.125 }, overrides: [{ when: { context: { gt: 100000 } }, price: 0.5, cache: { read: 0.05, write: 0.625 } }] }, output: { price: 0.5, overrides: [{ when: { context: { gt: 100000 } }, price: 2.5 }] } } }), {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
    tiers: [{ inputTokensAbove: 100000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  });
});

test('derived effort maps agree with pi built-ins for completions models', () => {
  for (const id of ['deepseek-v4.1-flash', 'glm-5.3', 'hy4', 'kimi-k3', 'kimi-k3.1-pro', 'minimax-m3.1-flash', 'step-5', 'grok-4.7', 'gpt-6-luna', 'gemini-4-argon']) {
    const mapped = mapModel(list.find((m) => m.id === id)!);
    assert.deepEqual(mapped?.thinkingLevelMap, builtins.get(id)?.thinkingLevelMap, id);
  }
});

test('supportedLevels follows pi-ai getSupportedThinkingLevels', async () => {
  const modelsJs = findPackageFile(PI_DIR, '@earendil-works/pi-ai', 'dist/models.js');
  assert.ok(modelsJs);
  const piAi = (await import(pathToFileURL(modelsJs).href)) as { getSupportedThinkingLevels: (m: unknown) => string[] };
  for (const model of builtins.values()) assert.deepEqual(supportedLevels(model), piAi.getSupportedThinkingLevels(model), model.id);
  for (const entry of list) {
    const mapped = mapModel(entry);
    if (mapped) assert.deepEqual(supportedLevels(mapped), piAi.getSupportedThinkingLevels(mapped), mapped.id);
  }
});

test('buildCatalog overrides built-ins with data only and adds new ids in full', () => {
  // Made up: pi may ship every id of the saved list.
  const unknown = { ...list.find((m) => m.id === 'kimi-k3.1-pro')!, id: 'not-in-pi' };
  const { modelsJson, models } = buildCatalog([...list, unknown], builtins);
  const provider = modelsJson.providers['opencode-go'];
  const kimi = provider.modelOverrides['kimi-k3.1-pro'];
  assert.deepEqual(Object.keys(kimi ?? {}).sort(), ['contextWindow', 'cost', 'input', 'maxTokens', 'name']);
  for (const added of provider.models) {
    assert.ok(!builtins.has(added.id), `${added.id} is built in`);
    assert.match(added.baseUrl, /^https:\/\/opencode\.ai\/inference\/go\//);
  }
  assert.ok(provider.models.some((m) => m.id === 'not-in-pi'), 'an id pi does not ship');
  const picked = models.find((m) => m.id === 'kimi-k3.1-pro');
  assert.deepEqual(picked?.effortLevels, ['low', 'high', 'max']);
  assert.equal(picked?.defaultEffort, 'max');
  assert.equal(picked?.contextWindow, 1048576);
  assert.equal(models.find((m) => m.id === 'subq-savant-1.4-free')?.free, true, 'price 0 is marked free');
  assert.equal(models.length, new Set(models.map((m) => m.id)).size);
});

function fakeFetch(response: (url: string) => Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return { calls, fetch: async (url: string, init: RequestInit) => { calls.push({ url, init }); return response(url); } };
}

test('catalog: built-ins without cache, live fetch writes cache and models.json, failure keeps the cache', async () => {
  const dir = await mkdtemp(path.join(tmp, 'c-'));
  const files = { cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'pi', 'models.json'), builtinsDir: BUILTINS_FILE ? path.dirname(BUILTINS_FILE) : null };
  const body = await readFile(FIXTURE, 'utf8');
  const ok = fakeFetch(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
  const first = new ModelCatalog({ ...files, fetch: ok.fetch });
  assert.equal(await first.init(), true);
  assert.equal(first.state.source, 'builtin');
  assert.ok(first.state.models.some((m) => m.id === 'kimi-k3.1-pro'));
  const updates: string[] = [];
  first.on('updated', (s) => updates.push(s.source));
  first.on('modelsJsonChanged', () => updates.push('models.json'));
  const live = await first.refresh();
  assert.equal(live.changed, true);
  assert.equal(live.state.source, 'live');
  assert.deepEqual(updates, ['live', 'models.json']);
  assert.equal(ok.calls[0]?.url, 'https://opencode.ai/inference/go/v1/models');
  assert.equal(ok.calls[0]?.init.credentials, 'omit');
  const written = JSON.parse(await readFile(files.modelsJsonFile, 'utf8'));
  assert.ok(written.providers['opencode-go'].modelOverrides['kimi-k3.1-pro']);
  assert.equal((await first.refresh()).changed, false, 'same list, same models.json');
  assert.deepEqual(updates, ['live', 'models.json', 'live'], 'an unchanged models.json is not announced');

  const offline = fakeFetch(async () => { throw new TypeError('getaddrinfo ENOTFOUND opencode.ai'); });
  const second = new ModelCatalog({ ...files, fetch: offline.fetch });
  assert.equal(await second.init(), false);
  assert.equal(second.state.source, 'cache');
  const failed = await second.refresh();
  assert.equal(failed.state.source, 'cache');
  assert.equal(failed.state.error?.code, 'network');
  assert.ok(failed.state.models.length > 25);

  const broken = new ModelCatalog({ ...files, cacheFile: path.join(dir, 'none.json'), fetch: fakeFetch(async () => new Response('{"data":[]}')).fetch });
  await broken.init();
  assert.equal((await broken.refresh()).state.error?.code, 'network');
});

test('catalog: without an OpenCode key its list is not asked for', async () => {
  const dir = await mkdtemp(path.join(tmp, 'k-'));
  const body = await readFile(FIXTURE, 'utf8');
  const net = fakeFetch(async () => new Response(body));
  let key = false;
  const catalog = new ModelCatalog({ cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'models.json'), builtinsDir: null, fetch: net.fetch, goKey: () => key });
  await catalog.init();
  assert.equal((await catalog.refresh()).state.error, null);
  assert.equal(net.calls.length, 0);
  key = true;
  assert.equal((await catalog.refresh()).state.source, 'live');
  assert.equal(net.calls.length, 1);
});

test('catalog: a key added while a round runs still gets the list, and a removed one takes the error along', async () => {
  const dir = await mkdtemp(path.join(tmp, 'k-'));
  const body = await readFile(FIXTURE, 'utf8');
  let release = () => {};
  const slow = new Promise<void>((resolve) => { release = resolve; });
  let online = true;
  const net = fakeFetch(async (url) => {
    if (!url.startsWith('http://slow.test/')) return online ? new Response(body) : Promise.reject(new Error('offline'));
    await slow;
    return new Response('{"data":[{"id":"m"}]}');
  });
  let key = false;
  const addedFile = path.join(dir, 'providers.json');
  await writeFile(addedFile, JSON.stringify({ version: 1, llama: null, compatible: [{ id: 'custom-0a1b2c3d', name: 'Slow', baseUrl: 'http://slow.test/v1' }] }));
  const catalog = new ModelCatalog({ cacheFile: path.join(dir, 'catalog.json'), addedFile, modelsJsonFile: path.join(dir, 'models.json'), builtinsDir: null, fetch: net.fetch, goKey: () => key });
  await catalog.init();
  const started = catalog.refresh();
  key = true;
  const changed = catalog.keysChanged();
  release();
  await Promise.all([started, changed]);
  assert.equal(catalog.state.source, 'live');

  online = false;
  assert.equal((await catalog.refresh()).state.error?.code, 'network');
  key = false;
  await catalog.keysChanged();
  assert.equal(catalog.state.error, null);
});

test('catalog: refreshing one provider asks only that one for its list', async () => {
  const dir = await mkdtemp(path.join(tmp, 'o-'));
  const body = await readFile(FIXTURE, 'utf8');
  const net = fakeFetch(async (url) => new Response(url.startsWith('http://local.test/') ? '{"data":[{"id":"m"}]}' : body));
  const addedFile = path.join(dir, 'providers.json');
  await writeFile(addedFile, JSON.stringify({ version: 1, llama: null, compatible: [{ id: 'custom-0a1b2c3d', name: 'Local', baseUrl: 'http://local.test/v1' }] }));
  const catalog = new ModelCatalog({ cacheFile: path.join(dir, 'catalog.json'), addedFile, modelsJsonFile: path.join(dir, 'models.json'), builtinsDir: null, fetch: net.fetch });
  await catalog.init();
  const local = await catalog.refreshProvider('custom-0a1b2c3d');
  assert.deepEqual(net.calls.map((c) => c.url), ['http://local.test/v1/models']);
  assert.ok(local.models.some((m) => m.ref === 'custom-0a1b2c3d/m'));
  const go = await catalog.refreshProvider('opencode-go');
  assert.deepEqual(net.calls.slice(1).map((c) => c.url), ['https://opencode.ai/inference/go/v1/models']);
  assert.equal(go.source, 'live');
  await assert.rejects(catalog.refreshProvider('custom-ffffffff'), /unknown provider/);
});

test('catalog: every offered provider has bundled models, and pi\'s default model of each exists', async () => {
  const dir = await mkdtemp(path.join(tmp, 'p-'));
  const catalog = new ModelCatalog({ cacheFile: path.join(dir, 'catalog.json'), addedFile: path.join(dir, 'providers.json'), modelsJsonFile: path.join(dir, 'models.json'), builtinsDir: BUILTINS_FILE ? path.dirname(BUILTINS_FILE) : null, fetch: fakeFetch(async () => new Response('{}')).fetch });
  await catalog.init();
  for (const p of PROVIDERS) {
    assert.ok(catalog.state.models.some((m) => m.provider === p.id), `${p.id} has models`);
    const found = catalog.find(modelRef(p.id, p.defaultModel));
    assert.equal(found?.provider, p.id, `${p.id} default ${p.defaultModel}`);
    assert.equal(found?.ref, modelRef(p.id, p.defaultModel));
  }
  assert.equal(catalog.find('kimi-k3.1-pro'), undefined, 'a ref needs its provider');
  assert.equal(catalog.find('azure/gpt-6.2-sol'), undefined, 'providers nullcode does not offer are not listed');
  assert.ok(catalog.state.models.filter((m) => m.provider === 'openrouter').every((m) => !/image|classifier/i.test(m.api)), 'OpenRouter image and classifier models are dropped');
  assert.ok(catalog.state.models.every((m) => MODEL_REF.test(m.ref)), 'every ref passes the bridge validator');
  assert.equal(catalog.find('opencode/big-pickle')?.free, true, 'Zen price-0 models are marked free');
});

test('model refs split at the first slash; ids may contain slashes and colons', () => {
  assert.deepEqual(parseModelRef('openrouter/moonshotai/kimi-k2.7-code:free'), { provider: 'openrouter', id: 'moonshotai/kimi-k2.7-code:free' });
  assert.deepEqual(parseModelRef('glm-5.3'), { provider: '', id: 'glm-5.3' });
  assert.ok(MODEL_REF.test('huggingface/moonshotai/Kimi-K2.7-Code'));
  for (const id of ['/models/llama-3', 'C:\\m\\q.gguf', 'qwen3@q4_k_m', '@cf/meta/llama', 'My Model.gguf', '../models/q.gguf', '~openai/gpt-latest', 'x']) {
    assert.ok(MODEL_REF.test(`custom-0a1b2c3d/${id}`), id);
    assert.deepEqual(parseModelRef(`custom-0a1b2c3d/${id}`), { provider: 'custom-0a1b2c3d', id });
  }
  for (const id of ['', ' x', 'x ', 'a\nb', 'a\0b', 'x'.repeat(201)]) assert.ok(!MODEL_REF.test(`x/${id}`), JSON.stringify(id));
  assert.ok(!MODEL_REF.test('Bad/x'));
});

/** pi's providers: one model data file each. */
function piProviderIds(): string[] {
  return readdirSync(path.dirname(BUILTINS_FILE!)).filter((f) => f.endsWith('.json') && !f.startsWith('.')).map((f) => f.slice(0, -'.json'.length));
}

test('PROVIDERS agree with pi: the variables pi reads keys from and pi\'s default model per provider', async () => {
  const envKeysJs = findPackageFile(PI_DIR, '@earendil-works/pi-ai', 'dist/env-api-keys.js');
  assert.ok(envKeysJs, 'pi-ai env-api-keys.js not found');
  const { getEnvApiKey, findEnvKeys } = (await import(pathToFileURL(envKeysJs).href)) as {
    getEnvApiKey: (provider: string, env: Record<string, string>) => string | undefined;
    findEnvKeys: (provider: string, env: Record<string, string>) => string[] | undefined;
  };
  const { defaultModelPerProvider } = (await import(pathToFileURL(path.join(PI_DIR, 'dist', 'core', 'model-resolver.js')).href)) as { defaultModelPerProvider: Record<string, string> };
  const everySet = new Proxy({}, { get: () => 'k' }) as Record<string, string>;
  const piVariables = new Set(piProviderIds().flatMap((id) => findEnvKeys(id, everySet) ?? []));
  assert.deepEqual(PI_KEY_VARIABLES, piVariables, 'every variable pi reads a key from is dropped from what pi inherits');
  for (const p of PROVIDERS) {
    assert.equal(getEnvApiKey(p.id, { [p.env]: 'k' }), 'k', `${p.id} reads ${p.env}`);
    assert.ok(findEnvKeys(p.id, everySet)?.includes(p.env), `${p.id} reads ${p.env}`);
    assert.equal(defaultModelPerProvider[p.id], p.defaultModel, `${p.id} default model`);
  }
});

test('every pi provider is offered or named as not supported yet', async () => {
  assert.ok(BUILTINS_FILE);
  const piProviders = piProviderIds();
  const ours = [...PROVIDERS, ...UNSUPPORTED_PROVIDERS].map((p) => p.id);
  assert.equal(new Set(ours).size, ours.length, 'no provider is listed twice');
  assert.deepEqual(new Set(ours), new Set(piProviders));
});
