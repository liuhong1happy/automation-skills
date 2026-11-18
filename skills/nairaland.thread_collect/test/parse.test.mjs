import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildPageUrl,
  buildResult,
  normalizeParams,
  parseReplies,
  parseThreadMeta,
  parseThreadUrl,
  splitThreadPosts,
} from '../src/parse.mjs';

const THREAD = 'https://www.nairaland.com/8784892/2022-toyota-rav4-2.0l-cvt';

test('parseThreadUrl accepts a thread detail page and normalizes it', () => {
  const parsed = parseThreadUrl(THREAD);
  assert.equal(parsed.id, '8784892');
  assert.equal(parsed.slug, '2022-toyota-rav4-2.0l-cvt');
  assert.equal(parsed.baseUrl, THREAD);
  assert.equal(parsed.url, THREAD);
  assert.equal(parsed.startPage, 1);
  assert.equal(parsed.host, 'www.nairaland.com');
});

test('parseThreadUrl accepts bare nairaland.com and an explicit page segment', () => {
  const parsed = parseThreadUrl('http://nairaland.com/123/some-slug/4');
  assert.equal(parsed.baseUrl, 'http://nairaland.com/123/some-slug');
  assert.equal(parsed.startPage, 4);
});

test('parseThreadUrl rejects board list pages', () => {
  for (const url of [
    'https://www.nairaland.com/autos',
    'https://www.nairaland.com/autos/2',
    'https://www.nairaland.com/',
  ]) {
    assert.throws(() => parseThreadUrl(url), (error) => {
      assert.ok(error instanceof ParamError);
      assert.equal(error.code, 'url_not_allowed');
      return true;
    });
  }
});

test('parseThreadUrl enforces the host whitelist without prefix matching', () => {
  for (const url of [
    'https://evil.com/123/slug',
    'https://www.nairaland.com.evil.com/123/slug',
    'https://m.nairaland.com/123/slug',
    'ftp://www.nairaland.com/123/slug',
    'javascript:alert(1)',
    'not a url',
    '',
  ]) {
    assert.throws(() => parseThreadUrl(url), (error) => {
      assert.equal(error.code, 'url_not_allowed');
      return true;
    });
  }
});

test('maxReplies defaults to 100 and clamps to 1..500', () => {
  const base = { url: THREAD };
  assert.equal(normalizeParams(base).maxReplies, 100);
  assert.equal(normalizeParams({ ...base, maxReplies: 0 }).maxReplies, 1);
  assert.equal(normalizeParams({ ...base, maxReplies: 501 }).maxReplies, 500);
  assert.equal(normalizeParams({ ...base, maxReplies: 250 }).maxReplies, 250);
  assert.equal(normalizeParams({ ...base, maxReplies: '12' }).maxReplies, 12);
  assert.equal(normalizeParams({ ...base, maxReplies: 'nope' }).maxReplies, 100);
  assert.equal(normalizeParams({ ...base, maxReplies: Number.NaN }).maxReplies, 100);
});

test('boolean params default to true and reject wrong types', () => {
  const normalized = normalizeParams({ url: THREAD });
  assert.equal(normalized.includeText, true);
  assert.equal(normalized.headless, true);

  assert.throws(() => normalizeParams({ url: THREAD, includeText: 'yes' }), (error) => {
    assert.equal(error.code, 'invalid_param');
    return true;
  });
  assert.throws(() => normalizeParams({ url: THREAD, headless: 1 }), (error) => {
    assert.equal(error.code, 'invalid_param');
    return true;
  });
});

test('timeoutMs defaults to 180000 and clamps to 30000..600000', () => {
  assert.equal(normalizeParams({ url: THREAD }).timeoutMs, 180000);
  assert.equal(normalizeParams({ url: THREAD, timeoutMs: 1000 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ url: THREAD, timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ url: THREAD, timeoutMs: '45000' }).timeoutMs, 45000);
});

test('buildPageUrl builds Nairaland thread pagination paths', () => {
  assert.equal(buildPageUrl(THREAD, 1), THREAD);
  assert.equal(buildPageUrl(THREAD, 3), `${THREAD}/3`);
  assert.throws(() => buildPageUrl(THREAD, 0), (error) => error.code === 'invalid_param');
});

test('splitThreadPosts keeps the original post out of replies', () => {
  const posts = [
    { id: 'op', author: 'OP', text: 'original' },
    { id: '1', author: 'A', text: 'reply 1' },
    { id: '2', author: 'B', text: 'reply 2' },
  ];
  const { first, replies } = splitThreadPosts(posts);
  assert.equal(first.id, 'op');
  assert.deepEqual(replies.map((post) => post.id), ['1', '2']);

  const empty = splitThreadPosts([]);
  assert.equal(empty.first, null);
  assert.deepEqual(empty.replies, []);
});

test('parseReplies trims fields, drops empties, and dedupes by id', () => {
  const replies = parseReplies([
    { id: '111', author: '  Alice  ', postedAt: ' 1:00pm On Jan 02, 2020 ', text: '  Hello\r\nworld  ' },
    { id: '111', author: 'duplicate', postedAt: 'later', text: 'duplicate id' },
    { id: '222', author: 'Bob', postedAt: 'today', text: '   ' },
    { id: null, author: null, postedAt: null, text: '   ' },
    { id: '333', author: 'Cara', postedAt: 'yesterday', text: 'Hi' },
    { id: null, author: 'Cara', postedAt: 'yesterday', text: 'Hi' },
  ]);

  assert.deepEqual(replies, [
    { author: 'Alice', postedAt: '1:00pm On Jan 02, 2020', text: 'Hello\nworld' },
    { author: 'Bob', postedAt: 'today', text: '' },
    { author: 'Cara', postedAt: 'yesterday', text: 'Hi' },
  ]);
});

test('parseReplies omits text when includeText is false', () => {
  const replies = parseReplies([
    { id: '1', author: 'Alice', postedAt: 'today', text: 'Hello' },
  ], false);
  assert.deepEqual(replies, [{ author: 'Alice', postedAt: 'today' }]);
});

test('parseThreadMeta keeps nullable fields and conditionally includes body', () => {
  const meta = parseThreadMeta({
    title: '  Title  ',
    author: ' Alice ',
    postedAt: ' 1pm ',
    board: ' Autos ',
    body: ' Body ',
  });
  assert.deepEqual(meta, {
    title: 'Title',
    author: 'Alice',
    postedAt: '1pm',
    board: 'Autos',
    body: 'Body',
  });
  assert.deepEqual(parseThreadMeta({}, true), {
    title: null,
    author: null,
    postedAt: null,
    board: null,
    body: null,
  });
  assert.deepEqual(parseThreadMeta({ title: 'T' }, false), {
    title: 'T',
    author: null,
    postedAt: null,
    board: null,
  });
});

test('buildResult returns the documented shape and truncates replies', () => {
  const replies = [
    { id: '1', author: 'A', postedAt: 't1', text: 'one' },
    { id: '2', author: 'B', postedAt: 't2', text: 'two' },
  ];
  const result = buildResult({
    url: THREAD,
    meta: { title: 'Title', author: 'OP', postedAt: 't0', board: 'Autos', body: 'body' },
    replies,
    includeText: true,
    maxReplies: 1,
  });

  assert.deepEqual(result, {
    site: 'nairaland.com',
    thread: {
      url: THREAD,
      title: 'Title',
      author: 'OP',
      postedAt: 't0',
      board: 'Autos',
      body: 'body',
    },
    replies: [{ author: 'A', postedAt: 't1', text: 'one' }],
    count: 1,
  });
});

test('buildResult treats zero replies as a valid result', () => {
  const result = buildResult({
    url: THREAD,
    meta: { title: 'Title' },
    replies: [],
    includeText: false,
    maxReplies: 100,
  });
  assert.equal(result.count, 0);
  assert.deepEqual(result.replies, []);
  assert.equal('body' in result.thread, false);
});
