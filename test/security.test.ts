import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { CONTENT_SECURITY_POLICY, isAppUrl, mimeType, resolveAppFile } from '../src/main/security.ts';

const ROOT = path.resolve('/tmp/nullcode-renderer');

test('isAppUrl trusts only nullcode://app', () => {
  assert.ok(isAppUrl('nullcode://app/index.html'));
  assert.ok(isAppUrl('nullcode://app/'));
  for (const url of [
    'nullcode://evil/index.html',
    'nullcode://app.evil/index.html',
    'https://app/index.html',
    'file:///tmp/nullcode-renderer/index.html',
    'devtools://devtools/bundled/inspector.html',
    'about:blank',
    '',
    'not a url',
  ]) {
    assert.equal(isAppUrl(url), false, url);
  }
});

test('resolveAppFile maps app URLs inside the renderer dir', () => {
  assert.equal(resolveAppFile('nullcode://app/', ROOT), path.join(ROOT, 'index.html'));
  assert.equal(resolveAppFile('nullcode://app/index.js', ROOT), path.join(ROOT, 'index.js'));
  assert.equal(resolveAppFile('nullcode://app/a/b.css?x=1#y', ROOT), path.join(ROOT, 'a', 'b.css'));
  // The URL parser folds dot segments before the handler sees the path, so these stay inside ROOT.
  assert.equal(resolveAppFile('nullcode://app/../secret', ROOT), path.join(ROOT, 'secret'));
  assert.equal(resolveAppFile('nullcode://app/a/%2e%2e/%2e%2e/secret', ROOT), path.join(ROOT, 'secret'));
  // An encoded absolute path is still taken relative to ROOT.
  assert.equal(resolveAppFile('nullcode://app/%2fetc%2fpasswd', ROOT), path.join(ROOT, 'etc', 'passwd'));
});

test('resolveAppFile rejects traversal, foreign origins and bad encoding', () => {
  for (const url of [
    'nullcode://app/%2e%2e%2fsecret',
    'nullcode://app/a/..%2f..%2fsecret',
    'nullcode://app/%00',
    'nullcode://app/%E0%A4%A',
    'nullcode://other/index.html',
    'https://app/index.html',
  ]) {
    assert.equal(resolveAppFile(url, ROOT), null, url);
  }
});

test('mimeType covers the renderer build files', () => {
  assert.match(mimeType('index.html'), /^text\/html/);
  assert.match(mimeType('index.js'), /^text\/javascript/);
  assert.match(mimeType('styles.css'), /^text\/css/);
  assert.equal(mimeType('blob.bin'), 'application/octet-stream');
});

test('the CSP allows no remote or inline code', () => {
  const directives = new Map(CONTENT_SECURITY_POLICY.split(';').map((d) => {
    const [name = '', ...values] = d.trim().split(/\s+/);
    return [name, values] as const;
  }));
  assert.deepEqual(directives.get('default-src'), ["'none'"]);
  assert.deepEqual(directives.get('script-src'), ["'self'"]);
  assert.deepEqual(directives.get('connect-src'), ["'none'"]);
  assert.deepEqual(directives.get('object-src'), ["'none'"]);
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /unsafe-|https?:|\*/);
});
