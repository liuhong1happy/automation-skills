import test from 'node:test';
import assert from 'node:assert/strict';

import {
  id,
  version,
  parseBoardUrl,
  normalizeParams,
  buildCollectResult,
  execute,
} from '../src/skill.mjs';

const codeIs = (code) => (error) => error.code === code;

test('identity: id and version match the package', () => {
  assert.equal(id, 'autosandcartalk.collect');
  assert.equal(version, '0.1.0');
});

test('parseBoardUrl accepts apex and www hosts', () => {
  assert.equal(parseBoardUrl('https://autosandcartalk.com/forums/toyota.16/').hostname, 'autosandcartalk.com');
  assert.equal(parseBoardUrl('https://www.autosandcartalk.com/forums/toyota.16/').hostname, 'www.autosandcartalk.com');
  assert.equal(parseBoardUrl('http://www.autosandcartalk.com/search/?q=x').protocol, 'http:');
});

test('parseBoardUrl keeps path, query and hash for the caller', () => {
  const url = parseBoardUrl('https://www.autosandcartalk.com/search/?q=rav4&page=2#top');
  assert.equal(url.pathname, '/search/');
  assert.equal(url.search, '?q=rav4&page=2');
  assert.equal(url.hash, '#top');
});

test('parseBoardUrl rejects foreign hosts', () => {
  assert.throws(() => parseBoardUrl('https://nairaland.com/autos'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('https://autosandcartalk.com.evil.test/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('https://evil.test/?next=autosandcartalk.com'), codeIs('url_not_allowed'));
});

test('parseBoardUrl rejects non-http(s) protocols', () => {
  assert.throws(() => parseBoardUrl('javascript:alert(1)'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('ftp://autosandcartalk.com/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('file:///etc/passwd'), codeIs('url_not_allowed'));
});

test('parseBoardUrl rejects credentials, relative paths and empty input', () => {
  assert.throws(() => parseBoardUrl('https://user:pass@www.autosandcartalk.com/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl('/forums/toyota.16/'), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl(''), codeIs('url_not_allowed'));
  assert.throws(() => parseBoardUrl(undefined), codeIs('url_not_allowed'));
});

test('normalizeParams applies defaults', () => {
  const params = normalizeParams({ boardUrl: 'https://www.autosandcartalk.com/forums/toyota.16/' });
  assert.equal(params.boardUrl, 'https://www.autosandcartalk.com/forums/toyota.16/');
  assert.equal(params.maxPosts, 20);
  assert.equal(params.headless, true);
  assert.equal(params.timeoutMs, 180000);
});

test('normalizeParams clamps maxPosts to 1..50', () => {
  const base = 'https://www.autosandcartalk.com/forums/toyota.16/';
  assert.equal(normalizeParams({ boardUrl: base, maxPosts: 0 }).maxPosts, 1);
  assert.equal(normalizeParams({ boardUrl: base, maxPosts: 51 }).maxPosts, 50);
  assert.equal(normalizeParams({ boardUrl: base, maxPosts: '7' }).maxPosts, 7);
  assert.equal(normalizeParams({ boardUrl: base, maxPosts: 'nope' }).maxPosts, 20);
});

test('normalizeParams clamps timeoutMs to 5000..600000', () => {
  const base = 'https://www.autosandcartalk.com/forums/toyota.16/';
  assert.equal(normalizeParams({ boardUrl: base, timeoutMs: 1 }).timeoutMs, 5000);
  assert.equal(normalizeParams({ boardUrl: base, timeoutMs: 999999 }).timeoutMs, 600000);
});

test('normalizeParams only honors boolean headless', () => {
  const base = 'https://www.autosandcartalk.com/forums/toyota.16/';
  assert.equal(normalizeParams({ boardUrl: base, headless: false }).headless, false);
  assert.equal(normalizeParams({ boardUrl: base, headless: 'false' }).headless, true);
});

test('normalizeParams requires a whitelisted boardUrl', () => {
  assert.throws(() => normalizeParams({}), codeIs('url_not_allowed'));
  assert.throws(
    () => normalizeParams({ boardUrl: 'https://example.test/forums/toyota.16/' }),
    codeIs('url_not_allowed'),
  );
});

test('buildCollectResult outputs the fixed shape', () => {
  const result = buildCollectResult('https://www.autosandcartalk.com/forums/toyota.16/', [
    { url: 'https://www.autosandcartalk.com/threads/x.1/', title: 'X', author: 'a', postedAt: '2026-11-01T00:00:00Z', excerpt: 'e', extra: 'drop' },
  ]);
  assert.deepEqual(Object.keys(result), ['site', 'boardUrl', 'posts', 'count']);
  assert.equal(result.site, 'autosandcartalk.com');
  assert.equal(result.count, 1);
  assert.deepEqual(result.posts[0], {
    url: 'https://www.autosandcartalk.com/threads/x.1/',
    title: 'X',
    author: 'a',
    postedAt: '2026-11-01T00:00:00Z',
    excerpt: 'e',
  });
});

test('buildCollectResult distinguishes zero results from failure', () => {
  const result = buildCollectResult('https://www.autosandcartalk.com/forums/toyota.16/', []);
  assert.equal(result.count, 0);
  assert.deepEqual(result.posts, []);
});

test('execute rejects a foreign boardUrl before any browser/network work', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }
  let launched = false;
  const sdk = {
    SkillError,
    AbortError: class AbortError extends Error {},
    assertPublicHttpUrl: async () => {},
    ensureProfileDir: () => '/tmp/profile',
    launchChrome: async () => {
      launched = true;
      throw new Error('must not launch');
    },
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
  };
  await assert.rejects(
    execute({
      params: { boardUrl: 'https://evil.test/forums/toyota.16/' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    codeIs('url_not_allowed'),
  );
  assert.equal(launched, false);
});

test('buildCollectResult fills missing fields with null', () => {
  const result = buildCollectResult('https://www.autosandcartalk.com/forums/toyota.16/', [{ url: 'u' }]);
  assert.deepEqual(result.posts[0], {
    url: 'u',
    title: null,
    author: null,
    postedAt: null,
    excerpt: null,
  });
});
