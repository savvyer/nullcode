import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Session } from 'electron';
import { SPEECH_DIR } from '../scripts/fetch-tools.mjs';
import { createHandlers, dispatch } from '../src/main/api.ts';
import { Dictation, type Heard, type Recognizer } from '../src/main/speech/dictation.ts';
import { loadEngine } from '../src/main/speech/engine.ts';
import { SpeechService, type SpeechChild, type SpeechReply, type SpeechRequest } from '../src/main/speech/service.ts';
import { AppSettingsStore } from '../src/main/settings.ts';
import { lockDownSession } from '../src/main/web-security.ts';
import { placeText, takePieces } from '../src/renderer/logic/voice.ts';
import { SAMPLE_RATE, type SpeechLanguage } from '../src/shared/speech.ts';
import { tempDir } from './helpers/temp.ts';

/** Hears one word a second, named after its language; all audio is speech. */
function recognizer(heard: (seconds: number) => Heard[]) {
  const sessions = new Map<number, { language: SpeechLanguage; samples: number }>();
  let seq = 0;
  const fake: Recognizer = {
    open(language) {
      sessions.set(++seq, { language, samples: 0 });
      return seq;
    },
    push(id, pcm) {
      const s = sessions.get(id);
      assert.ok(s, 'a freed session is not used');
      s.samples += pcm.length;
      return [{ type: 'partial', open: [], tail: Array.from({ length: Math.floor(s.samples / SAMPLE_RATE) }, () => ({ text: s.language })) }];
    },
    finish: () => [],
    free: (id) => { sessions.delete(id); },
    speechOf: (pcm) => pcm,
    languagesOf: (speech) => heard(speech.length / SAMPLE_RATE),
  };
  return { fake, open: () => sessions.size };
}
const second = () => new Float32Array(SAMPLE_RATE);

test('a sure detector switches the language and the new one hears the recording from its start', () => {
  const { fake, open } = recognizer((s) => [{ language: 'ru', p: s >= 2 ? 0.9 : 0.5 }]);
  const d = new Dictation(fake, null, 'en');
  assert.deepEqual(d.push(second()), { text: 'en', detected: null });
  assert.deepEqual(d.push(second()), { text: 'ru ru', detected: 'ru' });
  assert.deepEqual(d.finish(), { text: 'ru ru', detected: 'ru' });
  assert.equal(open(), 0, 'every session is freed');
});

test('a language once found moves only on a surer answer', () => {
  for (const [p, text] of [[0.7, 'ru ru ru ru ru'], [0.85, 'en en en en en']] as const) {
    const { fake } = recognizer((s) => [s >= 5 ? { language: 'en', p } : { language: 'ru', p: 0.9 }]);
    const d = new Dictation(fake, null, 'en');
    for (let i = 0; i < 5; i++) d.push(second());
    assert.equal(d.finish().text, text);
  }
});

test('a short recording takes the likeliest language the model has, unless that is a guess', () => {
  const half = new Float32Array(SAMPLE_RATE / 2);
  for (const [p, language] of [[0.45, 'ru'], [0.3, 'en']] as const) {
    const opened: string[] = [];
    const { fake } = recognizer(() => [{ language: 'other', p: 0.5 }, { language: 'ru', p }]);
    const d = new Dictation({ ...fake, open: (l) => { opened.push(l); return fake.open(l); } }, null, 'en');
    d.push(half);
    assert.equal(d.finish().detected, null, 'not sure, so not remembered');
    assert.equal(opened.at(-1), language);
  }
});

test('each sentence gets its own language', () => {
  // English, then Russian: a pause ends a sentence every 3 s; the first language of a sentence is the last one's.
  const { fake, open } = recognizer(() => assert.fail('replaced below'));
  let sentence = 0;
  let heard = 0;
  const opened: SpeechLanguage[] = [];
  const talk: Recognizer = {
    ...fake,
    open: (l) => { opened.push(l); return fake.open(l); },
    push: (id, pcm) => {
      const events = fake.push(id, pcm);
      heard += pcm.length;
      return heard % (3 * SAMPLE_RATE) === 0 ? [...events, { type: 'eou', p: 0.4 + 0.2 * (sentence + 1) }] : events;
    },
    languagesOf: () => [{ language: ['en', 'ru'][sentence] ?? 'en', p: 0.95 }],
  };
  const d = new Dictation(talk, null, 'en');
  d.push(new Float32Array(3 * SAMPLE_RATE));
  sentence = 1;
  assert.deepEqual(opened, ['en', 'en']);
  assert.deepEqual(d.push(second()).text, 'en en en ru');
  assert.equal(opened.at(-1), 'ru');
  assert.deepEqual(d.finish(), { text: 'en en en ru', detected: 'ru' });
  assert.equal(open(), 0);
});

test('a pause inside a sentence does not end it', () => {
  const { fake } = recognizer(() => []);
  let opened = 0;
  const d = new Dictation({ ...fake, open: (l) => { opened++; return fake.open(l); }, push: (id, pcm) => [...fake.push(id, pcm), { type: 'eou', p: 0.3 }] }, null, 'en');
  assert.equal(d.push(second()).text, 'en');
  assert.equal(opened, 1);
});

test('a long silence is neither analysed nor heard again', () => {
  const { fake } = recognizer(() => [{ language: 'ru', p: 0.95 }]);
  let silent = true;
  let longest = 0;
  let replayed = 0;
  const d = new Dictation({
    ...fake,
    speechOf: (pcm) => { longest = Math.max(longest, pcm.length); return silent ? new Float32Array() : pcm; },
    open: (l) => { replayed = 0; return fake.open(l); },
    push: (id, pcm) => { replayed += pcm.length; return fake.push(id, pcm); },
  }, null, 'en');
  for (let i = 0; i < 60; i++) d.push(second());
  assert.ok(longest <= 3 * SAMPLE_RATE, `${longest / SAMPLE_RATE} s analysed at once`);
  silent = false;
  d.push(second());
  assert.equal(d.finish().detected, 'ru');
  assert.ok(replayed <= 3 * SAMPLE_RATE, `${replayed / SAMPLE_RATE} s heard again`);
});

test('a set language is never looked for', () => {
  const { fake } = recognizer(() => assert.fail('detected'));
  const d = new Dictation(fake, 'uk', 'en');
  for (let i = 0; i < 3; i++) d.push(second());
  assert.deepEqual(d.finish(), { text: 'uk uk uk', detected: null });
});

test('the bundled model loads and hears nothing in silence', async () => {
  assert.ok(existsSync(SPEECH_DIR), 'the speech model is missing: run pnpm fetch-tools');
  const engine = loadEngine(SPEECH_DIR);
  const d = new Dictation(engine, null, 'en');
  for (let i = 0; i < 3; i++) d.push(second());
  assert.deepEqual(d.finish(), { text: '', detected: null });
  assert.equal(engine.speechOf(second()).length, 0);
  const likely = engine.languagesOf(second()).filter((l) => l.p > 0).map((l) => l.language);
  assert.equal(likely.every((l) => ['en', 'ru', 'other'].includes(l)), true, `only what is looked for: ${likely.join()}`);
});

test('the speech process recovers from a failed call', async () => {
  let ask: (e: { data: SpeechRequest }) => void = () => {};
  const replies: SpeechReply[] = [];
  Object.defineProperty(process, 'parentPort', { configurable: true, value: { on: (_: string, l: typeof ask) => { ask = l; }, postMessage: (r: SpeechReply) => { replies.push(r); } } });
  const argv = process.argv[2];
  process.argv[2] = SPEECH_DIR;
  await import('../src/main/speech/process.ts');
  const start: SpeechRequest = { id: 1, op: 'start', language: null, guess: 'en' };
  ask({ data: start });
  // Not whole floats: stands in for a crash of the engine.
  ask({ data: { id: 2, op: 'push', audio: new Uint8Array(3) } });
  ask({ data: { id: 3, op: 'finish' } });
  ask({ data: { ...start, id: 4 } });
  ask({ data: { id: 5, op: 'push', audio: new Uint8Array(6400) } });
  ask({ data: { id: 6, op: 'finish' } });
  if (argv !== undefined) process.argv[2] = argv;
  assert.deepEqual(replies.map((r) => r.error === undefined), [true, false, false, true, true, true]);
  assert.deepEqual(replies.at(-1)?.value, { text: '', detected: null });
});

function child() {
  const sent: SpeechRequest[] = [];
  let reply: (r: SpeechReply) => void = () => {};
  let exit = () => {};
  const it: SpeechChild = { send: (r) => { sent.push(r); }, kill: () => exit(), onReply: (l) => { reply = l; }, onExit: (l) => { exit = l; } };
  return { it, sent, reply: (r: SpeechReply) => reply(r), exit: () => exit() };
}

test('the service starts its process once, passes the setting on, and stops it when idle', async () => {
  const children: ReturnType<typeof child>[] = [];
  let choice: 'auto' | 'ru' = 'auto';
  const service = new SpeechService({ launch: () => { const c = child(); children.push(c); return c.it; }, language: () => choice, idleMs: 20 });
  const start = service.start('en');
  const [first] = children;
  assert.ok(first);
  assert.deepEqual(first.sent, [{ op: 'start', language: null, guess: 'en', id: 1 }]);
  first.reply({ id: 1, value: null });
  await start;
  const push = service.push(new Uint8Array(4));
  first.reply({ id: 2, value: { text: 'hi', detected: 'en' } });
  assert.deepEqual(await push, { text: 'hi', detected: 'en' });
  // The service's own timer does not keep the process alive.
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(service.push(new Uint8Array(4)), /no recording/);
  choice = 'ru';
  const again = service.start('en');
  assert.equal(children.length, 2);
  assert.deepEqual(children[1]?.sent, [{ op: 'start', language: 'ru', guess: 'en', id: 3 }]);
  children[1]?.exit();
  await assert.rejects(again, /exited/);
});

test('without the model files voice input says so', async () => {
  const service = new SpeechService({ launch: null, language: () => 'auto' });
  await assert.rejects(service.start('en'), (e: { error?: { code: string } }) => e.error?.code === 'tool-missing');
});

test('speech.push takes whole floats up to its limit', async () => {
  const handlers = createHandlers({ speech: { push: async () => ({ text: 'ok', detected: null }) } } as never);
  assert.equal((await dispatch(handlers['speech.push'], { audio: new Uint8Array(8) })).ok, true);
  for (const audio of [new Uint8Array(7), new Uint8Array(640_004), [0], 'x']) {
    const r = await dispatch(handlers['speech.push'], { audio });
    assert.equal(!r.ok && r.error.code, 'invalid-argument');
  }
});

test('only the app page gets a permission, and only the microphone', async () => {
  type Request = (contents: unknown, permission: string, callback: (ok: boolean) => void, details: object) => void;
  type Check = (contents: unknown, permission: string, origin: string, details: object) => boolean;
  const handlers = (microphone?: Parameters<typeof lockDownSession>[1]) => {
    let request: Request = () => {};
    let check: Check = () => true;
    lockDownSession({ setPermissionRequestHandler: (h: Request) => { request = h; }, setPermissionCheckHandler: (h: Check) => { check = h; }, setDevicePermissionHandler: () => {}, on: () => {} } as unknown as Session, microphone);
    return {
      request: (permission: string, details: object) => new Promise<boolean>((resolve) => request(null, permission, resolve, details)),
      check: (permission: string, details: object) => check(null, permission, '', details),
    };
  };
  const page = { requestingUrl: 'nullcode://app/index.html', isMainFrame: true };
  const app = handlers({ pageUrl: (url) => url === page.requestingUrl, askSystem: async () => true });
  assert.equal(await app.request('media', { ...page, mediaTypes: ['audio'] }), true);
  assert.equal(app.check('media', { ...page, mediaType: 'audio' }), true);
  for (const [permission, details] of [
    ['media', { ...page, mediaTypes: ['video'] }],
    ['media', { ...page, mediaTypes: ['audio', 'video'] }],
    ['media', { ...page, mediaTypes: ['audio'], isMainFrame: false }],
    ['media', { ...page, mediaTypes: ['audio'], requestingUrl: 'https://example.com/' }],
    ['geolocation', page],
  ] as const) assert.equal(await app.request(permission, details), false, JSON.stringify([permission, details]));
  assert.equal(app.check('media', { ...page, mediaType: 'video' }), false);
  const refused = handlers({ pageUrl: () => true, askSystem: async () => false });
  assert.equal(await refused.request('media', { ...page, mediaTypes: ['audio'] }), false);
  const browser = handlers();
  assert.equal(await browser.request('media', { ...page, mediaTypes: ['audio'] }), false, 'the built-in browser grants nothing');
  assert.equal(browser.check('media', { ...page, mediaType: 'audio' }), false);
});

test('dictated text is spaced from its neighbours', () => {
  assert.equal(placeText('Привет,', 'мир', 'ещё'), 'Привет, мир ещё');
  assert.equal(placeText('a ', 'b', ', c'), 'a b, c');
  assert.equal(placeText('(', 'b', ') [c]'), '( b) [c]');
  assert.equal(placeText('', 'b', '[c]'), 'b [c]');
  assert.equal(placeText('a', '', 'b'), 'ab');
});

test('pieces are taken whole and in order', () => {
  const pieces = [Float32Array.of(1, 2), Float32Array.of(3), Float32Array.of(4)];
  assert.deepEqual(new Float32Array(takePieces(pieces, 12).buffer), Float32Array.of(1, 2, 3));
  assert.deepEqual(new Float32Array(takePieces(pieces, 12).buffer), Float32Array.of(4));
  assert.equal(pieces.length, 0);
});

test('the voice settings have defaults, are checked and survive a restart', async () => {
  const file = path.join(await tempDir('nullcode-speech-test-'), 'settings.json');
  const store = new AppSettingsStore(file, 'en');
  const { speechLanguage, microphone, dictationKey } = store.get();
  assert.deepEqual({ speechLanguage, microphone, dictationKey }, { speechLanguage: 'auto', microphone: null, dictationKey: process.platform === 'darwin' ? 'metaright' : 'controlright' });
  const handlers = createHandlers({ settings: store } as never);
  for (const bad of [{ dictationKey: 'a' }, { dictationKey: 'escape' }, { microphone: { id: '' , name: 'x' } }, { microphone: 'x' }, { speechLanguage: 'de' }]) {
    const r = await dispatch(handlers['settings.set'], bad);
    assert.equal(!r.ok && r.error.code, 'invalid-argument', JSON.stringify(bad));
  }
  const wanted = { speechLanguage: 'ru', microphone: { id: 'abc', name: 'Headset' }, dictationKey: '' };
  assert.ok((await dispatch(handlers['settings.set'], wanted)).ok);
  const again = new AppSettingsStore(file, 'en');
  await again.load();
  const saved = again.get();
  assert.deepEqual({ speechLanguage: saved.speechLanguage, microphone: saved.microphone, dictationKey: saved.dictationKey }, wanted);
});
