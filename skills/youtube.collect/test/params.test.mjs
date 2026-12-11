import assert from 'node:assert/strict';
import test from 'node:test';

import {
  InputError,
  LIMIT_DEFAULT,
  buildPeople,
  channelKeyFromUrl,
  dedupeVideoUrls,
  finalizeCollect,
  isOutsideWindow,
  normalizeChannelUrl,
  normalizeParams,
  normalizePost,
  normalizeVideoUrl,
  parsePostedAt,
  parseTarget,
  videoIdFromUrl,
} from '../src/params.mjs';
import { execute as executeSkill } from '../src/skill.mjs';

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('parseTarget: canonicalizes channel forms', () => {
  assert.deepEqual(parseTarget('https://www.youtube.com/@ToyotaCars'), {
    kind: 'channel',
    handle: 'toyotacars',
    url: 'https://www.youtube.com/@toyotacars',
    videosUrl: 'https://www.youtube.com/@toyotacars/videos',
  });
  assert.deepEqual(parseTarget('https://m.youtube.com/@toyotacars/videos?view=0'), {
    kind: 'channel',
    handle: 'toyotacars',
    url: 'https://www.youtube.com/@toyotacars',
    videosUrl: 'https://www.youtube.com/@toyotacars/videos',
  });
  assert.equal(
    parseTarget('https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv/videos').url,
    'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv',
  );
  assert.equal(parseTarget('https://www.youtube.com/c/MyChannel').url, 'https://www.youtube.com/c/mychannel');
  assert.equal(parseTarget('https://www.youtube.com/user/OldUser').url, 'https://www.youtube.com/user/olduser');
});

test('parseTarget: canonicalizes video forms to watch URLs', () => {
  assert.deepEqual(parseTarget(VIDEO), { kind: 'video', handle: 'dQw4w9WgXcQ', url: VIDEO });
  assert.deepEqual(parseTarget('https://youtu.be/dQw4w9WgXcQ'), {
    kind: 'video',
    handle: 'dQw4w9WgXcQ',
    url: VIDEO,
  });
  assert.deepEqual(parseTarget('https://www.youtube.com/shorts/dQw4w9WgXcQ'), {
    kind: 'video',
    handle: 'dQw4w9WgXcQ',
    url: VIDEO,
  });
});

test('parseTarget: rejects hosts, protocols and unsupported paths', () => {
  for (const raw of [
    'https://evil.com/@toyotacars',
    'https://www.youtube.com.evil.com/watch?v=dQw4w9WgXcQ',
    'http://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://u:p@www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/embed/dQw4w9WgXcQ',
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/@ab',
    'https://www.youtube.com/channel/notachannel',
    'https://youtu.be/short',
    'not a url',
  ]) {
    expectInputError(() => parseTarget(raw), 'url_not_allowed');
  }
  expectInputError(() => parseTarget(''), 'invalid_params');
  expectInputError(() => parseTarget(undefined), 'invalid_params');
});

test('URL helpers: video/channel normalization, ids and dedupe', () => {
  assert.equal(normalizeVideoUrl('/watch?v=dQw4w9WgXcQ&t=10', 'https://www.youtube.com/'), VIDEO);
  assert.equal(normalizeVideoUrl('https://youtu.be/dQw4w9WgXcQ'), VIDEO);
  assert.equal(normalizeVideoUrl('https://www.youtube.com/@toyotacars'), null);
  assert.equal(videoIdFromUrl(VIDEO), 'dQw4w9WgXcQ');

  assert.equal(normalizeChannelUrl('/@ToyotaCars/videos'), 'https://www.youtube.com/@toyotacars');
  assert.equal(normalizeChannelUrl('https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv'), 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv');
  assert.equal(normalizeChannelUrl('https://www.youtube.com/@toyotacars/featured'), 'https://www.youtube.com/@toyotacars');
  assert.equal(normalizeChannelUrl('https://www.youtube.com/@toyotacars/unknown-tab'), null);
  assert.equal(normalizeChannelUrl(VIDEO), null);
  assert.equal(channelKeyFromUrl('https://www.youtube.com/@ToyotaCars'), 'toyotacars');

  assert.deepEqual(
    dedupeVideoUrls([
      VIDEO,
      'https://youtu.be/dQw4w9WgXcQ',
      'https://www.youtube.com/shorts/aaaaaaaaaaa',
      'https://evil.com/watch?v=dQw4w9WgXcQ',
    ]),
    [VIDEO, 'https://www.youtube.com/watch?v=aaaaaaaaaaa'],
  );
});

test('parsePostedAt: YouTube relative and absolute labels', () => {
  assert.equal(parsePostedAt('2026-01-05T10:00:00.000Z'), '2026-01-05T10:00:00.000Z');
  assert.equal(parsePostedAt('2 days ago', NOW), new Date(NOW - 2 * 86400000).toISOString());
  assert.equal(parsePostedAt('Streamed 3 years ago', NOW), new Date(NOW - 3 * 31536000000).toISOString());
  assert.equal(parsePostedAt('Premiered Jan 5, 2024', NOW), '2024-01-05T12:00:00.000Z');
  assert.equal(parsePostedAt('1 month ago', NOW), new Date(NOW - 2592000000).toISOString());
  assert.equal(parsePostedAt('yesterday', NOW), new Date(NOW - 86400000).toISOString());
  assert.equal(parsePostedAt('', NOW), null);
  assert.equal(parsePostedAt('whatever', NOW), null);
});

test('isOutsideWindow: only parseable timestamps can be outside', () => {
  assert.equal(isOutsideWindow('2026-12-01T00:00:00.000Z', 30, NOW), false);
  assert.equal(isOutsideWindow('2026-10-01T00:00:00.000Z', 30, NOW), true);
  assert.equal(isOutsideWindow(null, 30, NOW), false);
  assert.equal(isOutsideWindow('not-a-date', 30, NOW), false);
});

test('normalizeParams: defaults, clamping and strict booleans', () => {
  const base = { target: 'https://www.youtube.com/@toyotacars' };
  const defaults = normalizeParams(base);
  assert.equal(defaults.limit, LIMIT_DEFAULT);
  assert.equal(defaults.xDays, 30);
  assert.equal(defaults.includeComments, false);
  assert.equal(defaults.maxComments, 10);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 900000);
  assert.equal(defaults.accountRef, 'youtube-main');
  assert.equal(defaults.target.videosUrl, 'https://www.youtube.com/@toyotacars/videos');

  assert.equal(normalizeParams({ ...base, limit: 0 }).limit, 1);
  assert.equal(normalizeParams({ ...base, limit: 99 }).limit, 50);
  assert.equal(normalizeParams({ ...base, xDays: 999 }).xDays, 365);
  assert.equal(normalizeParams({ ...base, maxComments: 500 }).maxComments, 30);
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 60000);
  expectInputError(() => normalizeParams({ ...base, includeComments: 'yes' }), 'invalid_params');
  expectInputError(() => normalizeParams({ ...base, headless: 1 }), 'invalid_params');
  expectInputError(() => normalizeParams({ ...base, profileDir: 'relative' }), 'invalid_params');
});

test('normalizePost: fixes field shape and caps comments', () => {
  const post = normalizePost({
    url: VIDEO,
    title: '  Toyota Camry 2016 review  ',
    publishedAt: '2026-12-01T00:00:00.000Z',
    authorProfileUrl: 'https://www.youtube.com/@ToyotaCars',
    authorName: 'Toyota Cars',
    comments: Array.from({ length: 5 }, (_, index) => ({
      authorProfileUrl: `https://www.youtube.com/@buyer${index}`,
      authorName: `buyer${index}`,
      text: `How much? ${index}`,
      url: VIDEO,
    })),
  }, { includeComments: true, maxComments: 3, now: NOW });

  assert.equal(post.url, VIDEO);
  assert.equal(post.text, 'Toyota Camry 2016 review');
  assert.equal(post.postedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(post.authorUid, 'toyotacars');
  assert.equal(post.comments.length, 3);
  assert.equal(post.comments[0].authorUid, 'buyer0');
  assert.equal(post.comments[0].url, VIDEO);

  const noComments = normalizePost({ url: VIDEO }, { includeComments: false });
  assert.equal('comments' in noComments, false);
});

test('buildPeople: merges channel author and commenters with evidence', () => {
  const people = buildPeople([
    {
      url: VIDEO,
      text: 'Camry review',
      authorUid: 'toyotacars',
      authorName: 'Toyota Cars',
      authorProfileUrl: 'https://www.youtube.com/@toyotacars',
      comments: [
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.youtube.com/@buyer',
          text: 'price?',
          url: VIDEO,
        },
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.youtube.com/@buyer',
          text: 'price?',
          url: VIDEO,
        },
      ],
    },
  ], {
    uid: 'toyotacars',
    profileUrl: 'https://www.youtube.com/@toyotacars',
    name: 'Toyota Cars',
    bio: 'Lagos dealer',
  });

  assert.equal(people.length, 2);
  const channel = people.find((person) => person.uid === 'toyotacars');
  assert.equal(channel.evidence.length, 2);
  assert.ok(channel.evidence.some((entry) => entry.type === 'profile'
    && entry.url === 'https://www.youtube.com/@toyotacars'));
  const buyer = people.find((person) => person.uid === 'buyer');
  assert.equal(buyer.evidence.length, 1);
  assert.equal(buyer.evidence[0].type, 'comment');
});

test('finalizeCollect: window, dedupe, limit and zero-result shape', () => {
  const target = { kind: 'channel', handle: 'toyotacars', url: 'https://www.youtube.com/@toyotacars' };
  const report = finalizeCollect({
    target,
    posts: [
      { url: VIDEO, text: 'one', postedAt: '2026-12-10T00:00:00.000Z', authorProfileUrl: '/@toyotacars' },
      { url: 'https://youtu.be/dQw4w9WgXcQ', text: 'dup', postedAt: '2026-12-10T00:00:00.000Z' },
      { url: 'https://www.youtube.com/shorts/aaaaaaaaaaa', text: 'old', postedAt: '2026-01-01T00:00:00.000Z' },
      { url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', text: 'two', postedAt: null },
      { url: 'https://www.youtube.com/watch?v=ccccccccccc', text: 'three', postedAt: '2026-12-11T00:00:00.000Z' },
    ],
    limit: 2,
    xDays: 30,
    now: NOW,
  });

  assert.equal(report.site, 'youtube.com');
  assert.equal(report.target.kind, 'channel');
  assert.equal(report.count, 2);
  assert.deepEqual(report.posts.map((post) => post.text), ['one', 'two']);
  assert.equal(report.stats.postsSeen, 5);
  assert.equal(report.stats.duplicates, 1);
  assert.equal(report.stats.outsideWindow, 1);
  assert.equal(report.stats.timeUnknown, 1);
  assert.equal(report.stats.limitReached, true);
  assert.ok(report.skipped.some((entry) => entry.reason === 'duplicate'));
  assert.ok(report.skipped.some((entry) => entry.reason === 'outside_window'));
  assert.ok(report.skipped.some((entry) => entry.reason === 'limit_reached'));

  const empty = finalizeCollect({ target, posts: [], limit: 10, now: NOW });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.people, []);
});

test('execute: invalid target is rejected before Chrome launches', async () => {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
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
    executeSkill({
      params: { target: 'https://evil.example/@toyotacars' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
