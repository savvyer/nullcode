import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createHandlers, dispatch } from '../src/main/api.ts';
import { resolvePiEntry } from '../src/main/paths.ts';
import { ProjectRegistry } from '../src/main/projects.ts';
import { backendName, SecretStore } from '../src/main/secrets.ts';
import { AppSettingsStore, piSettingsPatch, writePiSettings } from '../src/main/settings.ts';
import { AGENT_DEFAULTS, DEFAULT_MODEL, KEY_OWNERS, modelRef, PROVIDERS } from '../src/shared/api.ts';
import { DEFAULT_SUBAGENT_DEPTH } from '../src/shared/subagents.ts';
import { fakeCrypto } from './helpers/crypto.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await tempDir('nullcode-stores-');

test('secrets: encrypted on disk, status shows only last 4, env gets each provider\'s variable', async () => {
  const file = path.join(tmp, 'secrets.json');
  const store = new SecretStore(file, fakeCrypto());
  await store.load();
  await store.set('opencode-go', 'sk-test-1234567890abcd');
  await store.set('kimi-coding', 'sk-kimi-zzzz-9999');
  await assert.rejects(store.set('amazon-bedrock', 'aws-zzzz-9999'), /unknown provider/);
  const onDisk = await readFile(file, 'utf8');
  assert.doesNotMatch(onDisk, /sk-test-1234567890abcd/);
  const status = await store.status();
  const go = status.providers.find((p) => p.id === 'opencode-go');
  assert.equal(go?.configured, true);
  assert.equal(go?.last4, 'abcd');
  assert.doesNotMatch(JSON.stringify(status), /sk-test/);
  assert.deepEqual(await store.envKeys(), { NULLCODE_KEY_OPENCODE_GO: 'sk-test-1234567890abcd', NULLCODE_KEY_KIMI_CODING: 'sk-kimi-zzzz-9999' }, 'under nullcode\'s names, never pi\'s');
  const ids = status.providers.map((p) => p.id);
  assert.ok(!ids.includes('opencode') && !ids.includes('moonshotai-cn'), 'Zen and Moonshot CN have no key row of their own');
  assert.deepEqual(ids, KEY_OWNERS.map((p) => p.id));
  assert.equal(status.providers.find((p) => p.id === 'moonshotai')?.name, 'Moonshot AI · Moonshot AI CN');
  assert.equal(status.providers[0]?.name, 'OpenCode Go · OpenCode Zen');
  assert.equal(store.hasKey('opencode'), true, 'Zen uses the OpenCode Go key');
  await assert.rejects(store.set('opencode', 'sk-zen-1234567890'), /unknown provider/);
  assert.equal(status.hasKey, true);
  const counting = fakeCrypto();
  let decrypted = 0;
  const decrypt = counting.decryptString;
  counting.decryptString = (enc) => { decrypted++; return decrypt(enc); };
  const cached = new SecretStore(file, counting);
  await cached.load();
  const changes: number[] = [];
  cached.on('changed', () => changes.push(1));
  await cached.envKeys();
  await cached.envKeys();
  assert.equal(decrypted, 2, 'each key decrypted once until the keys change');
  await cached.set('opencode-go', 'sk-test-0000000000wxyz');
  assert.deepEqual(await cached.envKeys(), { NULLCODE_KEY_OPENCODE_GO: 'sk-test-0000000000wxyz', NULLCODE_KEY_KIMI_CODING: 'sk-kimi-zzzz-9999' });
  assert.equal(decrypted, 4);
  assert.equal(changes.length, 1);
  const reloaded = new SecretStore(file, fakeCrypto());
  await reloaded.load();
  assert.equal((await reloaded.status()).providers.find((p) => p.id === 'kimi-coding')?.last4, '9999');
  await reloaded.remove('opencode-go');
  assert.deepEqual(await reloaded.envKeys(), { NULLCODE_KEY_KIMI_CODING: 'sk-kimi-zzzz-9999' });
  assert.equal((await reloaded.status()).hasKey, true, 'another provider still has a key');
  assert.equal(reloaded.hasKey('opencode-go'), false);
});

test('secrets: validation, unavailable encryption, e2e keys, backends', async () => {
  const store = new SecretStore(path.join(tmp, 's2.json'), fakeCrypto(false, 'basic_text'), { 'opencode-go': 'env-key' });
  await store.load();
  await assert.rejects(store.set('opencode-go', 'short'), /8-512/);
  await assert.rejects(store.set('opencode-go', 'has a space key'), /8-512/);
  await assert.rejects(store.set('nope', 'abcdefghij'), /unknown provider/);
  await assert.rejects(store.set('opencode-go', 'abcdefghijkl'), (e: { error?: { code?: string } }) => e.error?.code === 'encryption-unavailable');
  const status = await store.status();
  assert.equal(status.weak, true);
  assert.equal(status.providers[0]?.configured, true);
  assert.deepEqual(await store.envKeys(), { NULLCODE_KEY_OPENCODE_GO: 'env-key' }, 'a key handed in for a provider goes on under its variable');
  assert.equal(store.hasKey('opencode-go'), true);
  const own = new SecretStore(path.join(tmp, 's3.json'), fakeCrypto());
  await own.set('llama.cpp', 'EMPTY');
  assert.equal((await own.status()).added['llama.cpp']?.last4, '', "the user's own server takes a short key, which its last characters would give away");
  await assert.rejects(own.set('llama.cpp', 'a b'), /1-512/);
  assert.equal(backendName('darwin'), 'keychain');
  assert.equal(backendName('win32'), 'dpapi');
  assert.equal(backendName('linux', 'gnome_libsecret'), 'libsecret');
  assert.equal(backendName('linux', 'kwallet6'), 'kwallet');
  assert.equal(backendName('linux', 'basic_text'), 'basic_text');
});

test('Agent defaults equal pi 1.6.0 settings defaults', async () => {
  const piDir = path.resolve(path.dirname(resolvePiEntry()), '..', '..');
  const { SETTINGS_DEFAULTS: d } = (await import(pathToFileURL(path.join(piDir, 'dist', 'core', 'settings-defaults.js')).href)) as { SETTINGS_DEFAULTS: Record<string, any> };
  assert.deepEqual(
    { ...AGENT_DEFAULTS },
    {
      compactionEnabled: d['compaction'].enabled,
      keepRecentTokens: d['compaction'].keepRecentTokens,
      reserveTokens: d['compaction'].reserveTokens,
      retryEnabled: d['retry'].enabled,
      maxRetries: d['retry'].maxRetries,
      baseDelayMs: d['retry'].baseDelayMs,
      shellPath: '',
      skillCommands: d['enableSkillCommands'],
      // nullcode's own key, not pi's.
      subagentDepth: DEFAULT_SUBAGENT_DEPTH,
      webTools: true,
      browserTools: true,
      sandboxGithub: false,
    },
  );
});

test('app settings: defaults, sanitizing a hand-edited file, trust; an old projects list is dropped', async () => {
  const file = path.join(tmp, 'settings.json');
  await writeFile(file, JSON.stringify({ language: 'de', theme: 'blue', defaultModel: '../x', defaultEffort: 'max', projects: ['rel', '/a'], trust: { '/a': 'trusted', '/b': 'maybe' }, agent: { maxRetries: -1, keepRecentTokens: 5000, codemode: 'off' } }));
  const store = new AppSettingsStore(file, 'ru');
  await store.load();
  const s = store.get();
  assert.equal(s.language, 'ru');
  assert.equal(s.theme, 'system', 'an unknown theme falls back to the default');
  assert.equal(s.defaultModel, 'opencode-go/kimi-k3.1-pro');
  assert.equal(s.defaultEffort, 'max');
  assert.equal('projects' in s, false, 'the old projects list is not read');
  assert.deepEqual(s.trust, { '/a': 'trusted' });
  assert.equal(store.agent().maxRetries, 3);
  assert.equal(store.agent().keepRecentTokens, 5000);
  assert.equal('codemode' in store.agent(), false, 'a removed setting is dropped');
  await store.setTrust('/b', false);
  assert.equal(store.trustOf('/b'), 'denied');
  await store.updateAgent({ keepRecentTokens: 20000 });
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.agent ?? {}, {}, 'values equal to defaults are not stored');
  assert.equal(saved.projects, undefined, 'a save drops the old projects list');
  await store.updateAgent(null);
  assert.deepEqual(store.agent(), AGENT_DEFAULTS);
  const changes: string[][] = [];
  store.on('changed', ({ parts }) => changes.push(parts));
  await store.update({ theme: 'dark' });
  await store.update({ theme: 'dark' });
  assert.equal(store.get().theme, 'dark');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).theme, 'dark');
  assert.deepEqual(changes, [['theme']], 'the backend reapplies nativeTheme only on a real change');

  await writeFile(file, JSON.stringify({ defaultModel: 'glm-5.3' }));
  await store.load();
  assert.equal(store.get().defaultModel, 'opencode-go/glm-5.3', 'a bare id from an older file names an OpenCode Go model');
  await writeFile(file, JSON.stringify({ defaultModel: 'openrouter/moonshotai/kimi-k2.7-code:free' }));
  await store.load();
  assert.equal(store.get().defaultModel, 'openrouter/moonshotai/kimi-k2.7-code:free');
});

test('pi settings writer merges managed keys and keeps the rest', async () => {
  const file = path.join(tmp, 'pi-settings.json');
  await writeFile(file, JSON.stringify({ followUpMode: 'all', compaction: { enabled: false, custom: 1 }, shellPath: '/old', defaultThinkingLevel: 'high', codemode: { mode: 'only' } }));
  const patch = piSettingsPatch({ defaultModel: 'opencode-go/glm-5.3' }, { ...AGENT_DEFAULTS, retryEnabled: false }, null);
  assert.equal(await writePiSettings(file, patch), true);
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(written.followUpMode, 'all');
  assert.deepEqual(written.compaction, { enabled: true, custom: 1, keepRecentTokens: 20000, reserveTokens: 16384 });
  assert.equal(written.retry.enabled, false);
  assert.equal(written.shellPath, undefined);
  assert.equal(written.defaultProvider, 'opencode-go');
  assert.equal(written.defaultModel, 'glm-5.3');
  assert.equal('defaultThinkingLevel' in written, false, 'removed: a changed model would fall back to it');
  assert.equal(written.enableAnalytics, false);
  assert.deepEqual(written.codemode, { mode: 'on' }, 'an older codemode only is undone');
  assert.equal(await writePiSettings(file, patch), false, 'unchanged content is not rewritten');
  const routed = piSettingsPatch({ defaultModel: 'openrouter/moonshotai/kimi-k2.7-code' }, AGENT_DEFAULTS, null);
  assert.equal(routed['defaultProvider'], 'openrouter');
  assert.equal(routed['defaultModel'], 'moonshotai/kimi-k2.7-code');
  const win = piSettingsPatch({ defaultModel: 'x' }, AGENT_DEFAULTS, 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(win['shellPath'], 'C:\\Program Files\\Git\\bin\\bash.exe');
  const custom = piSettingsPatch({ defaultModel: 'x' }, { ...AGENT_DEFAULTS, shellPath: 'D:\\bash.exe' }, 'C:\\gitbash.exe');
  assert.equal(custom['shellPath'], 'D:\\bash.exe');
});

test('projects: picked folders are kept as their realpath, before session folders, without settings', async () => {
  const real = path.join(tmp, 'real-project');
  const link = path.join(tmp, 'linked-project');
  await mkdir(real, { recursive: true });
  await symlink(real, link, 'dir');
  const store = new AppSettingsStore(path.join(tmp, 'settings-link.json'), 'en');
  await store.load();
  const sessionDir = path.resolve('/session-project');
  const projects = new ProjectRegistry(store, { list: () => [{ kind: 'project', cwd: sessionDir, project: sessionDir }, { kind: 'nofolder', cwd: '/nofolder', project: '/nofolder' }] as never }, { projectOf: (p) => p });
  assert.deepEqual(projects.list(), [sessionDir], 'only session folders before a pick');
  const stored = await projects.remember(link);
  assert.equal(stored, await realpath(real));
  await projects.remember(real);
  assert.deepEqual(projects.list(), [stored, sessionDir], 'one picked project, not two');
  assert.equal(projects.resolve(stored), stored);
  assert.equal(new ProjectRegistry(store, { list: () => [] }, { projectOf: (p) => p }).list().length, 0, 'a new run forgets picked folders');
  await store.setTrust(stored, true);
  assert.equal(store.trustOf(await realpath(link)), 'trusted', 'trust matches the folder pi runs in');
});

test('removing a provider moves a default of its own to a connected model, before the removal is announced', async () => {
  const store = new AppSettingsStore(path.join(tmp, 'removal.json'), 'en');
  const keys = new Set<string>();
  let models = ['custom-aaaaaaaa/a', 'custom-bbbbbbbb/b'];
  const atRemoval: string[] = [];
  const catalog = {
    get state() { return { models: models.map((ref) => ({ ref, provider: ref.split('/')[0] })) }; },
    removeCompatible: async (id: string) => {
      atRemoval.push(store.get().defaultModel);
      models = models.filter((ref) => !ref.startsWith(id));
      return catalog.state;
    },
  };
  const secrets = { remove: async () => {}, status: async () => ({}), hasKey: (p: string) => p.startsWith('custom-') || keys.has(p) };
  const handlers = createHandlers({ settings: store, catalog, secrets } as never);
  const remove = async (id: string) => {
    const r = await dispatch(handlers['compatible.remove'], { id });
    assert.ok(r.ok);
    assert.equal(r.value.settings.defaultModel, store.get().defaultModel, 'the window learns the new default');
    return store.get().defaultModel;
  };
  await store.update({ defaultModel: 'custom-aaaaaaaa/a' });
  assert.equal(await remove('custom-bbbbbbbb'), 'custom-aaaaaaaa/a', 'another provider\'s removal leaves it');
  models.push('custom-bbbbbbbb/b');
  assert.equal(await remove('custom-aaaaaaaa'), 'custom-bbbbbbbb/b');
  keys.add('openrouter');
  assert.match(await remove('custom-bbbbbbbb'), /^openrouter\//);
  models = ['custom-aaaaaaaa/a'];
  keys.clear();
  await store.update({ defaultModel: 'custom-aaaaaaaa/a' });
  assert.equal(await remove('custom-aaaaaaaa'), DEFAULT_MODEL, 'nothing is connected');
  assert.deepEqual(atRemoval.slice(0, 2), ['custom-aaaaaaaa/a', 'custom-bbbbbbbb/b'], 'its sessions restart on the new default');
});

test('connecting a provider moves a default whose own provider is not connected to a model of the new one', async () => {
  const store = new AppSettingsStore(path.join(tmp, 'connecting.json'), 'en');
  const keys = new Set<string>();
  const models: Array<{ ref: string; provider: string }> = [];
  const catalog = {
    get state() { return { models }; },
    prepareCompatible: (input: object, id = 'custom-aaaaaaaa') => ({ id, input }),
    saveCompatible: async (provider: string) => { models.push({ ref: `${provider}/a`, provider }); return catalog.state; },
  };
  const secrets = { set: async (p: string) => { keys.add(p); }, status: async () => ({}), hasKey: (p: string) => p.startsWith('custom-') || keys.has(p) };
  const handlers = createHandlers({ settings: store, catalog, secrets } as never);
  const connect = async (provider: string) => {
    const r = await dispatch(handlers['secrets.set'], { provider, key: 'k' });
    assert.ok(r.ok);
    assert.equal(r.value.settings.defaultModel, store.get().defaultModel, 'the window learns the new default');
    return store.get().defaultModel;
  };
  const of = (id: string) => modelRef(id, PROVIDERS.find((p) => p.id === id)!.defaultModel);
  assert.equal(store.get().defaultModel, DEFAULT_MODEL);
  assert.equal(await connect('openrouter'), of('openrouter'));
  assert.equal(await connect(PROVIDERS[0]!.id), of('openrouter'), 'a default that is connected stays');
  keys.delete('openrouter');
  assert.equal(await connect('anthropic'), of('anthropic'), 'the one just connected, not another');

  await store.update({ defaultModel: DEFAULT_MODEL });
  keys.clear();
  const added = await dispatch(handlers['compatible.save'], { name: 'Mine', baseUrl: 'http://127.0.0.1:1/v1' });
  assert.ok(added.ok);
  assert.equal(added.value.settings.defaultModel, 'custom-aaaaaaaa/a');
});
