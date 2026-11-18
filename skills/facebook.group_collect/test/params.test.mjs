import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  buildCollectResult,
  normalizeParams,
  normalizePost,
  parseGroupUrl,
} from '../src/params.mjs';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('parseGroupUrl: canonicalizes group URLs to www', () => {
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/groups/123456/'), {
    kind: 'group',
    groupId: '123456',
    groupUrl: 'https://www.facebook.com/groups/123456',
  });
  assert.deepEqual(parseGroupUrl('https://m.facebook.com/groups/my-car-group?ref=bookmarks'), {
    kind: 'group',
    groupId: 'my-car-group',
    groupUrl: 'https://www.facebook.com/groups/my-car-group',
  });
  assert.deepEqual(parseGroupUrl('https://facebook.com/groups/My_Group.01'), {
    kind: 'group',
    groupId: 'My_Group.01',
    groupUrl: 'https://www.facebook.com/groups/My_Group.01',
  });
});

test('parseGroupUrl: accepts share group links', () => {
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/share/g/1AbC_d-9/'), {
    kind: 'share',
    groupId: '1AbC_d-9',
    groupUrl: 'https://www.facebook.com/share/g/1AbC_d-9',
  });
});

test('parseGroupUrl: rejects non-whitelisted hosts and protocols', () => {
  expectInputError(() => parseGroupUrl('https://evil.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com.evil.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://m.facebook.com@evil.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('http://www.facebook.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com:8443/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://u:p@www.facebook.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('javascript:alert(1)'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('not a url'), 'url_not_allowed');
});

test('parseGroupUrl: rejects non-group paths and reserved group pages', () => {
  expectInputError(() => parseGroupUrl('https://www.facebook.com/marketplace'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/123/members'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/feed'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/create'), 'url_not_allowed');
});

test('parseGroupUrl: missing groupUrl is an invalid param', () => {
  expectInputError(() => parseGroupUrl(undefined), 'invalid_params');
  expectInputError(() => parseGroupUrl('   '), 'invalid_params');
  expectInputError(() => parseGroupUrl(42), 'invalid_params');
});

test('normalizeParams: applies documented defaults', () => {
  const normalized = normalizeParams({ groupUrl: 'https://www.facebook.com/groups/42' });
  assert.equal(normalized.groupUrl, 'https://www.facebook.com/groups/42');
  assert.equal(normalized.groupId, '42');
  assert.equal(normalized.kind, 'group');
  assert.equal(normalized.maxPosts, 20);
  assert.equal(normalized.includeComments, false);
  assert.equal(normalized.headless, true);
  assert.equal(normalized.timeoutMs, 180000);
  assert.equal(normalized.accountRef, 'facebook-main');
  assert.equal(normalized.profileDir, null);
});

test('normalizeParams: maxPosts boundaries are inclusive', () => {
  const base = 'https://www.facebook.com/groups/42';
  assert.equal(normalizeParams({ groupUrl: base, maxPosts: 1 }).maxPosts, 1);
  assert.equal(normalizeParams({ groupUrl: base, maxPosts: 50 }).maxPosts, 50);
  assert.equal(normalizeParams({ groupUrl: base, maxPosts: '25' }).maxPosts, 25);
});

test('normalizeParams: rejects out-of-range or non-integer maxPosts', () => {
  const base = 'https://www.facebook.com/groups/42';
  for (const maxPosts of [0, 51, -1, 2.5, 'abc', true]) {
    expectInputError(() => normalizeParams({ groupUrl: base, maxPosts }), 'invalid_params');
  }
});

test('normalizeParams: booleans must be real booleans', () => {
  const base = 'https://www.facebook.com/groups/42';
  assert.equal(normalizeParams({ groupUrl: base, includeComments: true }).includeComments, true);
  assert.equal(normalizeParams({ groupUrl: base, headless: false }).headless, false);
  expectInputError(
    () => normalizeParams({ groupUrl: base, includeComments: 'true' }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ groupUrl: base, headless: 0 }), 'invalid_params');
});

test('normalizeParams: clamps timeoutMs to 30000-600000', () => {
  const base = 'https://www.facebook.com/groups/42';
  assert.equal(normalizeParams({ groupUrl: base, timeoutMs: 1 }).timeoutMs, 30000);
  assert.equal(normalizeParams({ groupUrl: base, timeoutMs: 9999999 }).timeoutMs, 600000);
  assert.equal(normalizeParams({ groupUrl: base, timeoutMs: 240000 }).timeoutMs, 240000);
  expectInputError(() => normalizeParams({ groupUrl: base, timeoutMs: 'soon' }), 'invalid_params');
});

test('normalizeParams: validates accountRef and profileDir', () => {
  const base = 'https://www.facebook.com/groups/42';
  assert.equal(normalizeParams({ groupUrl: base, accountRef: 'fb-alt' }).accountRef, 'fb-alt');
  assert.equal(normalizeParams({ groupUrl: base, profileDir: '/tmp/profile' }).profileDir, '/tmp/profile');
  expectInputError(() => normalizeParams({ groupUrl: base, accountRef: '' }), 'invalid_params');
  expectInputError(
    () => normalizeParams({ groupUrl: base, profileDir: 'relative/profile' }),
    'invalid_params',
  );
});

test('normalizePost: missing fields become null and comments are omitted by default', () => {
  assert.deepEqual(normalizePost({}), {
    url: null,
    author: null,
    text: null,
    postedAt: null,
  });
  assert.deepEqual(normalizePost({ url: ' u ', author: ' A ', text: ' hi ', postedAt: ' t ' }), {
    url: 'u',
    author: 'A',
    text: 'hi',
    postedAt: 't',
  });
  const withoutComments = normalizePost({ comments: [{ author: 'a', text: 'b' }] }, false);
  assert.equal('comments' in withoutComments, false);
});

test('normalizePost: comments are normalized and capped at five', () => {
  const comments = Array.from({ length: 7 }, (_, index) => ({
    author: `author-${index}`,
    text: `text-${index}`,
  }));
  const post = normalizePost({ comments }, true);
  assert.equal(post.comments.length, 5);
  assert.deepEqual(post.comments[0], {
    author: 'author-0',
    text: 'text-0',
    postedAt: null,
  });
  assert.deepEqual(normalizePost({}, true).comments, []);
});

test('buildCollectResult: fixed output shape and derived count', () => {
  const result = buildCollectResult({
    groupUrl: 'https://www.facebook.com/groups/42',
    groupName: 'Cars',
    posts: [{ url: 'https://www.facebook.com/groups/42/posts/1' }],
  });
  assert.deepEqual(Object.keys(result), ['site', 'groupUrl', 'groupName', 'posts', 'count']);
  assert.equal(result.site, 'facebook.com');
  assert.equal(result.groupName, 'Cars');
  assert.equal(result.count, 1);

  const empty = buildCollectResult({ groupUrl: 'https://www.facebook.com/groups/42' });
  assert.equal(empty.groupName, null);
  assert.deepEqual(empty.posts, []);
  assert.equal(empty.count, 0);
});
