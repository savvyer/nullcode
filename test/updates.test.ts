/**
 * Update check against a fake GitHub "latest release" answer: version comparison, the platform's
 * files from the release's list, and every failure reported as `network`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXTERNAL_URLS, LATEST_RELEASE_PAGE } from '../src/shared/api.ts';
import { AppFailure } from '../src/shared/errors.ts';
import type { FetchLike } from '../src/main/http.ts';
import { checkForUpdate, compareVersions, LATEST_RELEASE_URL } from '../src/main/updates.ts';
import { TARGETS } from '../scripts/package.mjs';
import { releaseFileName } from '../scripts/installers.mjs';

/** Every file scripts/package.mjs publishes for a version, plus the checksums file some releases add. */
const filesOf = (version: string) => Object.entries(TARGETS).flatMap(([target, spec]) => spec.files.map((ext) => releaseFileName(version, target, ext)));
const release = (tag: string) => ({ tag_name: tag, published_at: '2026-12-01T10:00:00Z', assets: [...filesOf(tag.slice(1)), 'SHA256SUMS'].map((name) => ({ name })) });

function fake(body: unknown, status = 200): { fetch: FetchLike; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  };
}

const failsWithNetwork = (e: unknown) => e instanceof AppFailure && e.error.code === 'network';

test('versions compare numerically; anything but major.minor.patch is not comparable', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9')! > 0);
  assert.ok(compareVersions('1.0.0', '1.0.1')! < 0);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  for (const bad of ['0.2', '0.2.0-rc.1', 'v0.2.0', '', '0.2.0 ']) assert.equal(compareVersions(bad, '0.2.0'), null, bad);
});

test('a newer release is reported with this platform\'s files from the packager; one GET without credentials', async () => {
  const f = fake(release('v0.4.0'));
  const at = async (platform: string, arch: string) => (await checkForUpdate({ fetch: f.fetch, currentVersion: '0.3.0', platform, arch })).assets;
  const linux = await checkForUpdate({ fetch: f.fetch, currentVersion: '0.3.0', platform: 'linux', arch: 'arm64' });
  assert.deepEqual(linux, { latest: '0.4.0', newer: true, publishedAt: '2026-12-01T10:00:00Z', assets: ['nullcode-0.4.0-linux-arm64.deb', 'nullcode-0.4.0-linux-arm64.rpm', 'nullcode-0.4.0-linux-arm64.tar.gz'] });
  assert.equal(f.calls[0]!.url, LATEST_RELEASE_URL);
  assert.equal(f.calls[0]!.init.method, 'GET');
  assert.equal(f.calls[0]!.init.credentials, 'omit');
  assert.equal(f.calls[0]!.init.redirect, 'error');
  assert.deepEqual(await at('darwin', 'arm64'), ['nullcode-0.4.0-mac-arm64.dmg']);
  assert.deepEqual(await at('win32', 'x64'), ['nullcode-0.4.0-win-x64.exe']);
  assert.deepEqual(await at('darwin', 'x64'), [], 'a target the release has no file for');
  for (const name of filesOf('0.4.0')) assert.match(name, /^nullcode-0\.4\.0-(mac|win|linux)-(arm64|x64)\.(dmg|exe|deb|rpm|tar\.gz)$/);
});

test('the same or an older release is not newer; a release without files gives none', async () => {
  assert.equal((await checkForUpdate({ fetch: fake(release('v0.3.0')).fetch, currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64' })).newer, false);
  assert.equal((await checkForUpdate({ fetch: fake(release('v0.2.0')).fetch, currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64' })).newer, false);
  const r = await checkForUpdate({ fetch: fake({ tag_name: 'v0.4.0' }).fetch, currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64' });
  assert.deepEqual([r.newer, r.assets, r.publishedAt], [true, [], null]);
});

test('HTTP errors, broken JSON, odd tags and fetch failures are network failures', async () => {
  const base = { currentVersion: '0.2.0', platform: 'darwin', arch: 'arm64' };
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ message: 'Not Found' }, 404).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: fake('<html>').fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: async () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024) } }) }), failsWithNetwork, 'over the size limit');
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ name: 'x' }).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ tag_name: 'nightly' }).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: async () => { throw new TypeError('net::ERR_INTERNET_DISCONNECTED'); } }), failsWithNetwork);
});

test('the latest release page is on the openExternal allowlist', () => {
  assert.ok((EXTERNAL_URLS as readonly string[]).includes(LATEST_RELEASE_PAGE));
  assert.match(LATEST_RELEASE_PAGE, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/latest$/);
});
