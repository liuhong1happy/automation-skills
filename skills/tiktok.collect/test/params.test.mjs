import assert from 'node:assert/strict';
import test from 'node:test';

import {
  InputError,
  LIMIT_DEFAULT,
  buildPeople,
  dedupeVideoUrls,
  finalizeCollect,
  handleFromProfileUrl,
  isOutsideWindow,
  normalizeParams,
  normalizePost,
  normalizeProfileUrl,
  normalizeVideoUrl,
  parsePostedAt,
  parseTarget,
  videoIdFromUrl,
} from '../src/params.mjs';
import { execute as executeSkill } from '../src/skill.mjs';

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('parseTarget: canonicalizes profile and video URLs', () => {
  assert.deepEqual(parseTarget('https://www.tiktok.com/@ToyotaCars'), {
    kind: 'profile',
    handle: 'toyotacars',
    url: 'https://www.tiktok.com/@toyotacars',
  });
  assert.deepEqual(parseTarget('https://m.tiktok.com/@toyotacars/video/7312345678901234567/?lang=en'), {
    kind: 'video',
    handle: 'toyotacars',
    url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
  });
});

test('parseTarget: rejects non-tiktok hosts, non-https, credentials and bad paths', () => {
  for (const raw of [
    'https://evil.com/@toyotacars',
    'https://www.tiktok.com.evil.com/@toyotacars',
    'http://www.tiktok.com/@toyotacars',
    'https://u:p@www.tiktok.com/@toyotacars',
    'https://www.tiktok.com:8443/@toyotacars',
    'https://www.tiktok.com/foryou',
    'https://www.tiktok.com/tag/cars',
    'https://www.tiktok.com/@toyotacars/video/abc',
    'https://www.tiktok.com/@toyotacars/photo/7312345678901234567',
    'not a url',
  ]) {
    expectInputError(() => parseTarget(raw), 'url_not_allowed');
  }
  expectInputError(() => parseTarget(''), 'invalid_params');
  expectInputError(() => parseTarget(undefined), 'invalid_params');
});

test('URL helpers: profile/video normalization, ids and dedupe', () => {
  assert.equal(normalizeProfileUrl('/@ToyotaCars'), 'https://www.tiktok.com/@toyotacars');
  assert.equal(normalizeProfileUrl('https://evil.com/@toyotacars'), null);
  assert.equal(normalizeProfileUrl('https://www.tiktok.com/@toyotacars/video/7312345678901234567'), null);
  assert.equal(handleFromProfileUrl('https://www.tiktok.com/@Foo.Bar'), 'foo.bar');

  assert.equal(
    normalizeVideoUrl('/@toyotacars/video/7312345678901234567?is_from_webapp=1'),
    'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
  );
  assert.equal(normalizeVideoUrl('https://www.tiktok.com/@toyotacars'), null);
  assert.equal(videoIdFromUrl('https://www.tiktok.com/@toyotacars/video/7312345678901234567'), '7312345678901234567');

  assert.deepEqual(
    dedupeVideoUrls([
      'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
      '/@ToyotaCars/video/7312345678901234567?x=1',
      'https://www.tiktok.com/@toyotacars/video/7312345678901234568',
      'https://evil.com/@toyotacars/video/7312345678901234569',
    ]),
    [
      'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
      'https://www.tiktok.com/@toyotacars/video/7312345678901234568',
    ],
  );
});

test('parsePostedAt: ISO, TikTok date and relative labels', () => {
  assert.equal(parsePostedAt('2026-01-05T10:00:00.000Z'), '2026-01-05T10:00:00.000Z');
  assert.equal(parsePostedAt('2024-1-5'), '2024-01-05T00:00:00.000Z');
  assert.equal(parsePostedAt('3d ago', NOW), '2026-12-09T12:00:00.000Z');
  assert.equal(parsePostedAt('2 weeks ago', NOW), '2026-11-28T12:00:00.000Z');
  assert.equal(parsePostedAt('an hour ago', NOW), '2026-12-12T11:00:00.000Z');
  assert.equal(parsePostedAt('yesterday', NOW), '2026-12-11T12:00:00.000Z');
  assert.equal(parsePostedAt('', NOW), null);
  assert.equal(parsePostedAt('unknown', NOW), null);
});

test('isOutsideWindow: only parseable timestamps can be outside', () => {
  assert.equal(isOutsideWindow('2026-12-01T00:00:00.000Z', 30, NOW), false);
  assert.equal(isOutsideWindow('2026-10-01T00:00:00.000Z', 30, NOW), true);
  assert.equal(isOutsideWindow(null, 30, NOW), false);
  assert.equal(isOutsideWindow('not-a-date', 30, NOW), false);
});

test('normalizeParams: defaults, clamping and strict booleans', () => {
  const base = { target: 'https://www.tiktok.com/@toyotacars' };
  const defaults = normalizeParams(base);
  assert.equal(defaults.limit, LIMIT_DEFAULT);
  assert.equal(defaults.xDays, 30);
  assert.equal(defaults.includeComments, false);
  assert.equal(defaults.maxComments, 10);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 900000);
  assert.equal(defaults.accountRef, 'tiktok-main');
  assert.equal(defaults.profileDir, null);

  assert.equal(normalizeParams({ ...base, limit: 0 }).limit, 1);
  assert.equal(normalizeParams({ ...base, limit: 99 }).limit, 50);
  assert.equal(normalizeParams({ ...base, xDays: 0 }).xDays, 1);
  assert.equal(normalizeParams({ ...base, maxComments: 99 }).maxComments, 30);
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 60000);
  assert.equal(normalizeParams({ ...base, includeComments: true }).includeComments, true);
  expectInputError(() => normalizeParams({ ...base, includeComments: 'true' }), 'invalid_params');
  expectInputError(() => normalizeParams({ ...base, headless: 0 }), 'invalid_params');
  expectInputError(() => normalizeParams({ ...base, profileDir: 'relative' }), 'invalid_params');
});

test('normalizePost: fixes field shape and caps comments', () => {
  const post = normalizePost({
    url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
    caption: '  Camry 2016 for sale  ',
    postedAt: '2026-12-01T00:00:00.000Z',
    authorProfileUrl: 'https://www.tiktok.com/@ToyotaCars',
    authorName: 'Toyota Cars',
    comments: Array.from({ length: 6 }, (_, index) => ({
      authorProfileUrl: `https://www.tiktok.com/@buyer${index}`,
      authorName: `buyer${index}`,
      text: `How much? ${index}`,
      url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
    })),
  }, { includeComments: true, maxComments: 4, now: NOW });

  assert.equal(post.url, 'https://www.tiktok.com/@toyotacars/video/7312345678901234567');
  assert.equal(post.text, 'Camry 2016 for sale');
  assert.equal(post.authorUid, 'toyotacars');
  assert.equal(post.comments.length, 4);
  assert.equal(post.comments[0].authorUid, 'buyer0');
  assert.equal(post.comments[0].url, 'https://www.tiktok.com/@toyotacars/video/7312345678901234567');

  const noComments = normalizePost({ url: '/@toyotacars/video/7312345678901234567' }, { includeComments: false });
  assert.equal('comments' in noComments, false);
});

test('buildPeople: merges author/commenters and keeps profile evidence url', () => {
  const people = buildPeople([
    {
      url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
      text: 'Camry for sale',
      authorUid: 'toyotacars',
      authorName: 'Toyota Cars',
      authorProfileUrl: 'https://www.tiktok.com/@toyotacars',
      comments: [
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.tiktok.com/@buyer',
          text: 'price?',
          url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
        },
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.tiktok.com/@buyer',
          text: 'price?',
          url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567',
        },
      ],
    },
  ], {
    uid: 'toyotacars',
    profileUrl: 'https://www.tiktok.com/@toyotacars',
    name: 'Toyota Cars',
    bio: 'Lagos dealer',
  });

  assert.equal(people.length, 2);
  const dealer = people.find((person) => person.uid === 'toyotacars');
  assert.equal(dealer.evidence.length, 2);
  assert.ok(dealer.evidence.some((entry) => entry.type === 'profile'
    && entry.url === 'https://www.tiktok.com/@toyotacars'));
  const buyer = people.find((person) => person.uid === 'buyer');
  assert.equal(buyer.evidence.length, 1);
  assert.equal(buyer.evidence[0].type, 'comment');
});

test('finalizeCollect: window, dedupe, limit and zero-result shape', () => {
  const target = { kind: 'video', handle: 'toyotacars', url: 'https://www.tiktok.com/@toyotacars/video/7312345678901234567' };
  const report = finalizeCollect({
    target,
    posts: [
      { url: '/@toyotacars/video/7312345678901234567', text: 'one', postedAt: '2026-12-10T00:00:00.000Z' },
      { url: 'https://www.tiktok.com/@ToyotaCars/video/7312345678901234567?x=1', text: 'dup', postedAt: '2026-12-10T00:00:00.000Z' },
      { url: '/@toyotacars/video/7312345678901234568', text: 'old', postedAt: '2026-01-01T00:00:00.000Z' },
      { url: '/@toyotacars/video/7312345678901234569', text: 'unknown time', postedAt: null },
    ],
    limit: 2,
    xDays: 30,
    now: NOW,
  });

  assert.equal(report.site, 'tiktok.com');
  assert.equal(report.target.kind, 'video');
  assert.equal(report.count, 2);
  assert.deepEqual(report.posts.map((post) => post.text), ['one', 'unknown time']);
  assert.equal(report.stats.duplicates, 1);
  assert.equal(report.stats.outsideWindow, 1);
  assert.equal(report.stats.timeUnknown, 1);
  assert.equal(report.stats.limitReached, false);
  assert.ok(report.skipped.some((entry) => entry.reason === 'duplicate'));
  assert.ok(report.skipped.some((entry) => entry.reason === 'outside_window'));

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
