import assert from 'node:assert/strict';
import test from 'node:test';

import {
  InputError,
  LIMIT_DEFAULT,
  buildPeople,
  dedupePostUrls,
  finalizeCollect,
  isOutsideWindow,
  normalizeParams,
  normalizePost,
  normalizePostUrl,
  normalizeProfileUrl,
  parsePostedAt,
  parseTarget,
  usernameFromProfileUrl,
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

test('parseTarget: canonicalizes profile and hashtag URLs', () => {
  assert.deepEqual(parseTarget('https://www.instagram.com/ToyotaCars/'), {
    kind: 'profile',
    handle: 'toyotacars',
    url: 'https://www.instagram.com/toyotacars/',
  });
  assert.deepEqual(parseTarget('https://m.instagram.com/nairaland.cars?hl=en'), {
    kind: 'profile',
    handle: 'nairaland.cars',
    url: 'https://www.instagram.com/nairaland.cars/',
  });
  assert.deepEqual(parseTarget('https://instagram.com/explore/tags/UsedCars/'), {
    kind: 'hashtag',
    handle: 'usedcars',
    url: 'https://www.instagram.com/explore/tags/usedcars/',
  });
});

test('parseTarget: rejects non-instagram hosts, non-https, credentials and reserved paths', () => {
  for (const raw of [
    'https://evil.com/toyotacars',
    'https://www.instagram.com.evil.com/toyotacars',
    'http://www.instagram.com/toyotacars',
    'https://u:p@www.instagram.com/toyotacars',
    'https://www.instagram.com:8443/toyotacars',
    'https://www.instagram.com/explore/',
    'https://www.instagram.com/p/CxYz12345/',
    'https://www.instagram.com/accounts/login/',
    'not a url',
  ]) {
    expectInputError(() => parseTarget(raw), 'url_not_allowed');
  }
  expectInputError(() => parseTarget(undefined), 'invalid_params');
  expectInputError(() => parseTarget(''), 'invalid_params');
  expectInputError(() => parseTarget(42), 'invalid_params');
});

test('URL helpers: profile/post normalization and dedupe', () => {
  assert.equal(
    normalizeProfileUrl('/ToyotaCars/'),
    'https://www.instagram.com/toyotacars/',
  );
  assert.equal(normalizeProfileUrl('https://evil.com/toyotacars'), null);
  assert.equal(normalizeProfileUrl('https://www.instagram.com/explore/tags/cars/'), null);
  assert.equal(usernameFromProfileUrl('https://www.instagram.com/Foo.Bar/'), 'foo.bar');

  assert.equal(
    normalizePostUrl('/p/CxYz12345/?utm=1', 'https://www.instagram.com/toyotacars/'),
    'https://www.instagram.com/p/CxYz12345/',
  );
  assert.equal(
    normalizePostUrl('https://www.instagram.com/reel/AbC_d-9/'),
    'https://www.instagram.com/reel/AbC_d-9/',
  );
  assert.equal(normalizePostUrl('https://www.instagram.com/toyotacars/'), null);
  assert.equal(normalizePostUrl('https://evil.com/p/CxYz12345/'), null);

  assert.deepEqual(
    dedupePostUrls([
      'https://www.instagram.com/p/Aaaaa1/',
      '/p/Aaaaa1/?x=1',
      'https://www.instagram.com/reel/Bbbbb2/',
      'https://evil.com/p/Ccccc3/',
      'https://www.instagram.com/p/Aaaaa1/',
    ]),
    [
      'https://www.instagram.com/p/Aaaaa1/',
      'https://www.instagram.com/reel/Bbbbb2/',
    ],
  );
});

test('parsePostedAt: ISO, absolute dates and relative labels', () => {
  assert.equal(parsePostedAt('2026-01-05T10:00:00.000Z'), '2026-01-05T10:00:00.000Z');
  assert.equal(parsePostedAt('2026-1-5'), '2026-01-05T00:00:00.000Z');
  assert.equal(parsePostedAt('January 5, 2024'), '2024-01-05T12:00:00.000Z');
  assert.equal(parsePostedAt('on Jan 5, 2024'), '2024-01-05T12:00:00.000Z');
  assert.equal(parsePostedAt('5 January 2024'), '2024-01-05T12:00:00.000Z');
  assert.equal(parsePostedAt('2 HOURS AGO', NOW), '2026-12-12T10:00:00.000Z');
  assert.equal(parsePostedAt('3d ago', NOW), '2026-12-09T12:00:00.000Z');
  assert.equal(parsePostedAt('an hour ago', NOW), '2026-12-12T11:00:00.000Z');
  assert.equal(parsePostedAt('yesterday', NOW), '2026-12-11T12:00:00.000Z');
  assert.equal(parsePostedAt('just now', NOW), '2026-12-12T12:00:00.000Z');
  assert.equal(parsePostedAt('', NOW), null);
  assert.equal(parsePostedAt('sometime last week', NOW), null);
});

test('isOutsideWindow: only parseable timestamps can be outside', () => {
  assert.equal(isOutsideWindow('2026-12-01T00:00:00.000Z', 30, NOW), false);
  assert.equal(isOutsideWindow('2026-10-01T00:00:00.000Z', 30, NOW), true);
  assert.equal(isOutsideWindow(null, 30, NOW), false);
  assert.equal(isOutsideWindow('not-a-date', 30, NOW), false);
  assert.equal(isOutsideWindow('2020-01-01T00:00:00.000Z', 0, NOW), false);
});

test('normalizeParams: defaults, clamping and strict booleans', () => {
  const defaults = normalizeParams({ target: 'https://www.instagram.com/toyotacars/' });
  assert.equal(defaults.limit, LIMIT_DEFAULT);
  assert.equal(defaults.xDays, 30);
  assert.equal(defaults.includeComments, false);
  assert.equal(defaults.maxComments, 10);
  assert.equal(defaults.headless, true);
  assert.equal(defaults.timeoutMs, 900000);
  assert.equal(defaults.accountRef, 'instagram-main');
  assert.equal(defaults.profileDir, null);

  const base = { target: 'https://www.instagram.com/toyotacars/' };
  assert.equal(normalizeParams({ ...base, limit: 0 }).limit, 1);
  assert.equal(normalizeParams({ ...base, limit: 99 }).limit, 50);
  assert.equal(normalizeParams({ ...base, xDays: 999 }).xDays, 365);
  assert.equal(normalizeParams({ ...base, maxComments: 500 }).maxComments, 30);
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }).timeoutMs, 60000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9e9 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ ...base, includeComments: true }).includeComments, true);

  expectInputError(
    () => normalizeParams({ ...base, includeComments: 'yes' }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({ ...base, headless: 1 }), 'invalid_params');
  expectInputError(
    () => normalizeParams({ ...base, profileDir: 'relative/path' }),
    'invalid_params',
  );
  expectInputError(() => normalizeParams({}), 'invalid_params');
});

test('normalizePost: fixes field shape and caps comments', () => {
  const post = normalizePost({
    url: 'https://www.instagram.com/p/CxYz12345/',
    text: '  Toyota Camry 2016 for sale  ',
    postedAt: '2026-12-01T00:00:00.000Z',
    authorProfileUrl: 'https://www.instagram.com/ToyotaCars/',
    authorName: 'Toyota Cars',
    comments: Array.from({ length: 5 }, (_, index) => ({
      authorProfileUrl: `https://www.instagram.com/user${index}/`,
      authorName: `user${index}`,
      text: `price? ${index}`,
      url: 'https://www.instagram.com/p/CxYz12345/',
    })),
  }, { includeComments: true, maxComments: 3, now: NOW });

  assert.equal(post.url, 'https://www.instagram.com/p/CxYz12345/');
  assert.equal(post.text, 'Toyota Camry 2016 for sale');
  assert.equal(post.postedAt, '2026-12-01T00:00:00.000Z');
  assert.equal(post.authorUid, 'toyotacars');
  assert.equal(post.comments.length, 3);
  assert.equal(post.comments[0].authorUid, 'user0');
  assert.equal(post.comments[0].url, 'https://www.instagram.com/p/CxYz12345/');

  const withoutComments = normalizePost({ url: '/p/CxYz12345/' }, { includeComments: false });
  assert.equal('comments' in withoutComments, false);
});

test('buildPeople: merges authors/commenters and dedupes evidence', () => {
  const people = buildPeople([
    {
      url: 'https://www.instagram.com/p/Aaaaa1/',
      text: 'Camry for sale',
      authorUid: 'dealer',
      authorName: 'Dealer',
      authorProfileUrl: 'https://www.instagram.com/dealer/',
      comments: [
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.instagram.com/buyer/',
          text: 'How much?',
          url: 'https://www.instagram.com/p/Aaaaa1/',
        },
        {
          authorUid: 'buyer',
          authorName: 'Buyer',
          authorProfileUrl: 'https://www.instagram.com/buyer/',
          text: 'How much?',
          url: 'https://www.instagram.com/p/Aaaaa1/',
        },
      ],
    },
    {
      url: 'https://www.instagram.com/p/Bbbbb2/',
      text: 'Another Camry',
      authorUid: 'dealer',
      authorName: 'Dealer',
      authorProfileUrl: 'https://www.instagram.com/dealer/',
    },
  ], {
    uid: 'dealer',
    profileUrl: 'https://www.instagram.com/dealer/',
    name: 'Dealer',
    bio: 'Lagos car dealer',
  });

  assert.equal(people.length, 2);
  const dealer = people.find((person) => person.uid === 'dealer');
  assert.equal(dealer.name, 'Dealer');
  assert.equal(dealer.evidence.length, 3);
  assert.ok(dealer.evidence.some((entry) => entry.type === 'profile'
    && entry.url === 'https://www.instagram.com/dealer/'));
  assert.ok(dealer.evidence.some((entry) => entry.type === 'post' && entry.text === 'Camry for sale'));

  const buyer = people.find((person) => person.uid === 'buyer');
  assert.equal(buyer.evidence.length, 1);
  assert.deepEqual(buyer.evidence[0], {
    type: 'comment',
    text: 'How much?',
    url: 'https://www.instagram.com/p/Aaaaa1/',
  });
});

test('finalizeCollect: window, dedupe, limit, report counts and zero-result shape', () => {
  const target = {
    kind: 'hashtag',
    url: 'https://www.instagram.com/explore/tags/usedcars/',
    handle: 'usedcars',
  };
  const report = finalizeCollect({
    site: 'instagram.com',
    accountRef: 'instagram-main',
    target,
    posts: [
      { url: '/p/Aaaaa1/', text: 'one', postedAt: '2026-12-10T00:00:00.000Z', authorProfileUrl: '/dealer/' },
      { url: '/p/Aaaaa1/?x=1', text: 'duplicate', postedAt: '2026-12-10T00:00:00.000Z' },
      { url: '/p/Bbbbb2/', text: 'old', postedAt: '2026-01-01T00:00:00.000Z' },
      { url: '/p/Ccccc3/', text: 'two', postedAt: '2026-12-11T00:00:00.000Z' },
      { url: '/p/Ddddd4/', text: 'three', postedAt: null },
      { url: '/p/Eeeee5/', text: 'four', postedAt: '2026-12-11T00:00:00.000Z' },
    ],
    limit: 3,
    xDays: 30,
    now: NOW,
  });

  assert.equal(report.site, 'instagram.com');
  assert.equal(report.target.kind, 'hashtag');
  assert.equal(report.count, 3);
  assert.deepEqual(report.posts.map((post) => post.text), ['one', 'two', 'three']);
  assert.equal(report.stats.postsSeen, 6);
  assert.equal(report.stats.duplicates, 1);
  assert.equal(report.stats.outsideWindow, 1);
  assert.equal(report.stats.timeUnknown, 1);
  assert.equal(report.stats.limitReached, true);
  assert.ok(report.skipped.some((entry) => entry.reason === 'outside_window'));
  assert.ok(report.skipped.some((entry) => entry.reason === 'duplicate'));
  assert.ok(report.skipped.some((entry) => entry.reason === 'limit_reached'));

  const empty = finalizeCollect({ target, posts: [], limit: 10, now: NOW });
  assert.equal(empty.count, 0);
  assert.deepEqual(empty.posts, []);
  assert.deepEqual(empty.people, []);
  assert.equal(empty.peopleCount, 0);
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
      params: { target: 'https://evil.example/toyotacars' },
      ctx: { sdk, signal: new AbortController().signal, log() {}, progress() {} },
    }),
    (error) => error.code === 'url_not_allowed',
  );
  assert.equal(launched, false);
});
