import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  SKILL_ID,
  actionHintsFor,
  buildAnalysisResult,
  buildListUrl,
  classifyPerson,
  cleanInline,
  computeDeadline,
  defaultListUrl,
  filterProfileLinks,
  isWithinWindow,
  looksLikeChinaExporter,
  mutualFriendsSignal,
  normalizeParams,
  parseFacebookTime,
  parseMutualFriends,
  parsePostPermalink,
  parseProfileLink,
  suggestedProfileType,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'audience-sample.json');
const NOW = new Date('2026-11-22T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function expectInputError(fn, message) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params', message);
    return true;
  });
}

test('manifest id matches the pure module', () => {
  assert.equal(SKILL_ID, 'facebook.audience_analyze');
});

test('normalizeParams: applies documented defaults', () => {
  const params = normalizeParams();
  assert.equal(params.accountRef, 'facebook-main');
  assert.equal(params.source, 'following');
  assert.equal(params.xDays, 30);
  assert.equal(params.maxPeople, 200);
  assert.equal(params.minConfidence, 0.6);
  assert.equal(params.dryRun, true);
  assert.equal(params.headless, false);
  assert.equal(params.timeoutMs, 900000);
  assert.equal(params.profileDir, null);
  assert.equal(params.minMutualFriends, 0);
  assert.equal(params.includeSuggestedPages, false);
  assert.equal(params.excludeExisting, true);
  assert.deepEqual(params.blacklistUrls, []);
});

test('normalizeParams: blacklistUrls are canonicalized and invalid entries ignored', () => {
  const params = normalizeParams({
    blacklistUrls: [
      'https://www.facebook.com/profile.php?id=61595567276881',
      'https://m.facebook.com/profile.php?id=61595567276881',
      'https://www.facebook.com/john.doe/',
      'https://example.com/nope',
      42,
    ],
  });
  assert.deepEqual(params.blacklistUrls, [
    'https://www.facebook.com/profile.php?id=61595567276881',
    'https://www.facebook.com/john.doe',
  ]);
  expectInputError(() => normalizeParams({ blacklistUrls: 'not-an-array' }));
});

test('normalizeParams: accepts all documented sources and integer strings', () => {
  assert.equal(normalizeParams({ source: 'friends' }).source, 'friends');
  assert.equal(normalizeParams({ source: 'both' }).source, 'both');
  assert.equal(normalizeParams({ source: 'suggested' }).source, 'suggested');
  assert.equal(normalizeParams({ source: ' FOLLOWING ' }).source, 'following');
  assert.equal(normalizeParams({ xDays: '30' }).xDays, 30);
  assert.equal(normalizeParams({ maxPeople: 1 }).maxPeople, 1);
  assert.equal(normalizeParams({ maxPeople: 500 }).maxPeople, 500);
  // §2.9.3: suggested defaults to 100; an explicit value still wins.
  assert.equal(normalizeParams({ source: 'suggested' }).maxPeople, 100);
  assert.equal(normalizeParams({ source: 'suggested', maxPeople: 150 }).maxPeople, 150);
  assert.equal(normalizeParams({ minConfidence: '0.75' }).minConfidence, 0.75);
  assert.equal(normalizeParams({ minMutualFriends: 0 }).minMutualFriends, 0);
  assert.equal(normalizeParams({ minMutualFriends: 100 }).minMutualFriends, 100);
  assert.equal(normalizeParams({ minMutualFriends: '12' }).minMutualFriends, 12);
  assert.equal(normalizeParams({ includeSuggestedPages: true }).includeSuggestedPages, true);
  assert.equal(normalizeParams({ excludeExisting: false }).excludeExisting, false);
});

test('normalizeParams: rejects invalid enums and out-of-range values', () => {
  expectInputError(() => normalizeParams({ source: 'followers' }));
  for (const xDays of [0, 181, -1, 2.5, 'month']) {
    expectInputError(() => normalizeParams({ xDays }), `xDays=${xDays}`);
  }
  for (const maxPeople of [0, 501, -1, 1.5, 'many']) {
    expectInputError(() => normalizeParams({ maxPeople }), `maxPeople=${maxPeople}`);
  }
  expectInputError(() => normalizeParams({ minConfidence: 1.1 }));
  expectInputError(() => normalizeParams({ minConfidence: 'high' }));
  for (const minMutualFriends of [-1, 101, 1.5, 'many']) {
    expectInputError(
      () => normalizeParams({ minMutualFriends }),
      `minMutualFriends=${minMutualFriends}`,
    );
  }
  expectInputError(() => normalizeParams({ includeSuggestedPages: 'yes' }));
  expectInputError(() => normalizeParams({ excludeExisting: 0 }));
});

test('normalizeParams: timeout is capped at the sidecar 1.8M ms budget', () => {
  assert.equal(normalizeParams({ timeoutMs: 1800000 }).timeoutMs, 1800000);
  // Larger values are clamped rather than rejected, matching sidecar runs.mjs.
  assert.equal(normalizeParams({ timeoutMs: 3600000 }).timeoutMs, 1800000);
  assert.equal(normalizeParams({ timeoutMs: 1000 }).timeoutMs, 60000);
});

test('normalizeParams: dryRun default true, booleans must be real booleans', () => {
  assert.equal(normalizeParams({ dryRun: false }).dryRun, false);
  assert.equal(normalizeParams({ headless: true }).headless, true);
  expectInputError(() => normalizeParams({ dryRun: 'false' }));
  expectInputError(() => normalizeParams({ headless: 0 }));
});

test('normalizeParams: accountRef and profileDir are validated', () => {
  assert.equal(normalizeParams({ accountRef: 'fb-alt' }).accountRef, 'fb-alt');
  assert.equal(normalizeParams({ profileDir: '/tmp/profile' }).profileDir, '/tmp/profile');
  expectInputError(() => normalizeParams({ accountRef: '' }));
  expectInputError(() => normalizeParams({ accountRef: 'bad/name' }));
  expectInputError(() => normalizeParams({ accountRef: '../escape' }));
  expectInputError(() => normalizeParams({ profileDir: 'relative/profile' }));
});

test('computeDeadline: uses the smaller budget and reserves cleanup time', () => {
  const start = 1000;
  assert.equal(computeDeadline(start, 900000, null), start + 880000);
  assert.equal(computeDeadline(start, 900000, 120000), start + 100000);
  assert.equal(computeDeadline(start, 900000, 10000), start + 1000);
});

test('parseFacebookTime / isWithinWindow: relative and ISO timestamps', () => {
  assert.equal(parseFacebookTime('2026-11-20T09:30:00.000Z', NOW).toISOString(), '2026-11-20T09:30:00.000Z');
  assert.equal(parseFacebookTime('3 hrs ago', NOW).getTime(), NOW.getTime() - 3 * 3600000);
  assert.equal(parseFacebookTime('2天前', NOW).getTime(), NOW.getTime() - 2 * DAY_MS);
  // 新版时间线 aria-label 常省略「前」。
  assert.equal(parseFacebookTime('2天', NOW).getTime(), NOW.getTime() - 2 * DAY_MS);
  assert.equal(parseFacebookTime('21分钟', NOW).getTime(), NOW.getTime() - 21 * 60000);
  // 绝对日期不能被当成「2026 年前」。
  assert.equal(parseFacebookTime('2026年11月24日周二17:21', NOW).getFullYear(), 2026);
  assert.equal(parseFacebookTime('not a time', NOW), null);

  assert.equal(isWithinWindow(new Date(NOW.getTime() - 30 * DAY_MS), 30, NOW), true);
  assert.equal(isWithinWindow(new Date(NOW.getTime() - 30 * DAY_MS - 1000), 30, NOW), false);
  assert.equal(isWithinWindow(null, 30, NOW), false);
});

test('classifyPerson: fixture covers dealer / importer / buyer_intent / no signal', async () => {
  const fixture = JSON.parse(await readFile(FIXTURE, 'utf8'));
  const now = new Date(fixture.now);
  for (const person of fixture.people) {
    const result = classifyPerson({
      headline: person.headline,
      posts: person.posts,
      xDays: fixture.xDays,
      now,
    });
    assert.equal(result.leadType, person.expected.leadType, `${person.uid} leadType`);
    if (person.expected.leadType) {
      assert.ok(
        result.confidence >= person.expected.minConfidence,
        `${person.uid} confidence ${result.confidence} < ${person.expected.minConfidence}`,
      );
      assert.ok(result.signals.length > 0, `${person.uid} has no evidence signals`);
      assert.ok(result.signals.every((signal) => signal.text), `${person.uid} signal text missing`);
    } else {
      assert.equal(result.signals.length, 0, `${person.uid} should have no signals`);
    }
  }
});

test('classifyPerson: outside-window posts do not count', () => {
  const result = classifyPerson({
    headline: 'Just a person',
    posts: [{
      url: 'https://www.facebook.com/p/posts/1',
      text: 'Looking for a clean Corolla, budget 8m',
      postedAt: '2026-09-01T07:00:00.000Z',
    }],
    xDays: 30,
    now: NOW,
  });
  assert.equal(result.leadType, '');
  assert.equal(result.postCount, 0);
});

test('classifyPerson: dealer signals win over a sale post that looks like intent', () => {
  const result = classifyPerson({
    headline: 'Car dealer in Lagos | Tokunbo cars',
    posts: [{
      url: 'https://www.facebook.com/dealer/posts/1',
      text: 'Anyone looking for a clean Camry? We have stock, price N8.5m',
      postedAt: '2026-11-20T10:00:00.000Z',
    }],
    xDays: 30,
    now: NOW,
  });
  assert.equal(result.leadType, 'dealer');
  assert.ok(result.confidence >= 0.6);
});

test('classifyPerson: negations and job/repair noise are not leads', () => {
  for (const sample of [
    { headline: 'Mechanic | car repairs and car wash', posts: [] },
    { headline: 'Not looking to buy, just browsing', posts: [] },
    { headline: '', posts: [{
      url: 'https://www.facebook.com/x/posts/1',
      text: 'I am not looking for a car, thanks',
      postedAt: '2026-11-20T10:00:00.000Z',
    }] },
  ]) {
    const result = classifyPerson({ ...sample, xDays: 30, now: NOW });
    assert.equal(result.leadType, '', JSON.stringify(sample));
  }
});

test('classifyPerson: procurement needs an explicit strong term', () => {
  const now = NOW;
  const cases = [
    {
      headline: 'Procurement manager | sourcing used vehicles',
      posts: [{ url: 'https://www.facebook.com/p/posts/1', text: 'We are buying used cars weekly', postedAt: '2026-11-20T10:00:00.000Z' }],
    },
    { headline: 'Buyer for Tokunbo cars, purchasing weekly', posts: [] },
    { headline: '采购经理，进口二手车 wholesale', posts: [] },
  ];
  for (const sample of cases) {
    const result = classifyPerson({ ...sample, xDays: 30, now });
    assert.equal(result.leadType, 'procurement', JSON.stringify(sample));
    assert.ok(result.confidence >= 0.55);
    assert.ok(result.signals.length > 0);
  }
});

test('classifyPerson: importer / dealer are not reclassified as procurement', () => {
  const importer = classifyPerson({
    headline: 'Car importer and clearing agent',
    posts: [{ url: 'https://www.facebook.com/p/posts/1', text: 'Container arriving next week', postedAt: '2026-11-20T10:00:00.000Z' }],
    xDays: 30,
    now: NOW,
  });
  assert.equal(importer.leadType, 'importer');

  const dealer = classifyPerson({
    headline: 'Tokunbo car dealer in Lagos',
    posts: [],
    xDays: 30,
    now: NOW,
  });
  assert.equal(dealer.leadType, 'dealer');
  assert.equal(dealer.categoryScores.procurement, 0);
});

test('parseMutualFriends: reads multilingual mutual-friend counts', () => {
  assert.equal(parseMutualFriends('John Doe · 12 mutual friends · Add friend'), 12);
  assert.equal(parseMutualFriends('Maya and 3 other mutual friends'), 3);
  assert.equal(parseMutualFriends('5 个共同好友'), 5);
  assert.equal(parseMutualFriends('共同好友 8 人'), 8);
  assert.equal(parseMutualFriends('Suggested for you'), 0);
  assert.equal(parseMutualFriends(''), 0);
  assert.deepEqual(mutualFriendsSignal(12), {
    type: 'mutual_friends', text: '12 mutual friends', url: null, postedAt: null,
  });
  assert.equal(mutualFriendsSignal(0), null);
});

test('suggestedProfileType: person cards vs suggested public pages', () => {
  assert.equal(suggestedProfileType('John Doe 12 mutual friends Add friend'), 'person');
  assert.equal(suggestedProfileType('Lagos Auto Hub Page · Car Dealership 12K followers Like'), 'page');
  assert.equal(suggestedProfileType('Jane Doe Follow'), 'person');
  assert.equal(suggestedProfileType('公共主页 公司 Like'), 'page');
  assert.equal(suggestedProfileType(''), 'person');
});

test('classifyPerson: emits at most five evidence signals and ISO lastPostAt', () => {
  const posts = Array.from({ length: 10 }, (_, i) => ({
    url: `https://www.facebook.com/dealer/posts/${i}`,
    text: `Toyota Camry ${2010 + i} for sale, price N8,500,000`,
    postedAt: new Date(NOW.getTime() - i * DAY_MS).toISOString(),
  }));
  const result = classifyPerson({ headline: 'Car dealer', posts, xDays: 30, now: NOW });
  assert.equal(result.leadType, 'dealer');
  assert.ok(result.signals.length <= 5);
  assert.equal(result.lastPostAt, posts[0].postedAt);
  assert.equal(result.postCount, 10);
});

test('parseProfileLink: canonicalizes numeric and people URLs', () => {
  assert.deepEqual(parseProfileLink('https://www.facebook.com/profile.php?id=1000012345'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=1000012345',
    userId: '1000012345',
  });
  assert.deepEqual(parseProfileLink('https://m.facebook.com/people/John-Autos/1000012345'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=1000012345',
    userId: '1000012345',
  });
  assert.deepEqual(parseProfileLink('https://www.facebook.com/johnautosltd/'), {
    profileUrl: 'https://www.facebook.com/johnautosltd',
    userId: 'johnautosltd',
  });
  assert.equal(parseProfileLink('https://www.facebook.com/groups/123'), null);
  assert.equal(parseProfileLink('https://evil.example.com/john'), null);
});

test('parsePostPermalink: accepts posts/permalink/share/photo links only', () => {
  assert.equal(
    parsePostPermalink('https://www.facebook.com/john/posts/123'),
    'https://www.facebook.com/john/posts/123',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/share/p/abc'),
    'https://www.facebook.com/share/p/abc',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/photo/?fbid=99&set=a.1'),
    'https://www.facebook.com/photo/?fbid=99&set=a.1',
  );
  assert.equal(parsePostPermalink('https://www.facebook.com/groups/123'), null);
});

test('parsePostPermalink: keeps video/reel permalinks so evidence has links', () => {
  assert.equal(
    parsePostPermalink('https://www.facebook.com/AutoExportMei/videos/1155480855432297/'),
    'https://www.facebook.com/AutoExportMei/videos/1155480855432297',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/reel/1234567890'),
    'https://www.facebook.com/reel/1234567890',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/AutoExportMei/reels/1234567890/?ref=1'),
    'https://www.facebook.com/AutoExportMei/reels/1234567890',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/share/v/abc123/'),
    'https://www.facebook.com/share/v/abc123',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/share/r/abc123/'),
    'https://www.facebook.com/share/r/abc123',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/watch/?v=1234567890&ref=watch'),
    'https://www.facebook.com/watch/?v=1234567890',
  );
  assert.equal(
    parsePostPermalink('https://www.facebook.com/video.php?v=1234567890'),
    'https://www.facebook.com/watch/?v=1234567890',
  );
});

test('filterProfileLinks: dedupes, drops UI labels and the logged-in profile', () => {
  const out = filterProfileLinks([
    { href: '/john.autos', text: 'John Autos Follow' },
    { href: '/john.autos', text: 'John Autos' },
    { href: '/me', text: 'Me' },
    { href: '/jane', text: 'Jane Doe' },
    { href: '/jane', text: 'Follow' },
  ], undefined, { excludeProfileUrls: ['https://www.facebook.com/me'] });
  assert.deepEqual(out.map((item) => item.profileUrl), [
    'https://www.facebook.com/john.autos',
    'https://www.facebook.com/jane',
  ]);
  assert.equal(out[0].name, 'John Autos');
  assert.equal(out[1].name, 'Jane Doe');
});

test('buildListUrl / defaultListUrl: handle vanity and numeric profiles', () => {
  assert.equal(defaultListUrl('following'), 'https://www.facebook.com/me/following');
  assert.equal(defaultListUrl('friends'), 'https://www.facebook.com/me/friends');
  assert.equal(defaultListUrl('groups'), null);
  assert.equal(
    buildListUrl('https://www.facebook.com/john.autos', 'friends'),
    'https://www.facebook.com/john.autos/friends',
  );
  assert.equal(
    buildListUrl('https://www.facebook.com/profile.php?id=1000012345', 'following'),
    'https://www.facebook.com/profile.php?id=1000012345&sk=following',
  );
  assert.equal(buildListUrl('https://www.facebook.com/john.autos', 'followers'), null);
});

test('actionHintsFor: read-only ledger hints per source', () => {
  assert.deepEqual(actionHintsFor('following')[0], {
    action: 'follow',
    scope: 'following',
    status: 'already_following',
    note: 'read-only observation from following list',
  });
  assert.equal(actionHintsFor('friends')[0].action, 'add_friend');
  assert.equal(actionHintsFor('friends')[0].status, 'already_friend');
});

test('buildAnalysisResult: deterministic ordering, capping and shape', () => {
  const result = buildAnalysisResult({
    source: 'both',
    xDays: 30,
    dryRun: true,
    accountRef: 'facebook-main',
    scanned: 4,
    minConfidence: 0.6,
    maxPeople: 2,
    people: [
      { uid: 'b', name: 'B', leadType: 'dealer', confidence: 0.7, source: 'following' },
      { uid: 'a', name: 'A', leadType: 'importer', confidence: 0.9, source: 'friends' },
      { uid: 'c', name: 'C', leadType: 'buyer_intent', confidence: 0.9, source: 'following' },
      { uid: 'd', name: 'D', leadType: '', confidence: 0.2, source: 'following' },
    ],
    skipped: [
      { stage: 'person', target: 'z', reason: 'no_signal' },
      { stage: 'person', target: 'z', reason: 'no_signal' },
      { stage: 'person', target: 'a', reason: 'profile_unavailable' },
    ],
    tookMs: 1234.6,
  });

  assert.deepEqual(Object.keys(result), [
    'site', 'source', 'xDays', 'dryRun', 'accountRef', 'scanned',
    'minConfidence', 'people', 'review', 'skipped', 'blacklist', 'tookMs',
  ]);
  assert.equal(result.site, 'facebook.com');
  assert.equal(result.source, 'both');
  assert.equal(result.tookMs, 1235);
  assert.deepEqual(result.people.map((person) => person.uid), ['a', 'c']);
  assert.deepEqual(result.skipped.map((entry) => entry.target), ['a', 'z']);
  assert.equal(result.skipped.length, 2);
});

test('buildAnalysisResult: empty input keeps the documented shape', () => {
  assert.deepEqual(buildAnalysisResult({}), {
    site: 'facebook.com',
    source: 'following',
    xDays: 30,
    dryRun: true,
    accountRef: 'facebook-main',
    scanned: 0,
    minConfidence: 0.6,
    people: [],
    review: [],
    skipped: [],
    blacklist: [],
    tookMs: 0,
  });
});

test('buildAnalysisResult: keeps source=suggested and profileType=page', () => {
  const result = buildAnalysisResult({
    source: 'suggested',
    people: [{
      uid: 'sug-1',
      name: 'Suggested Page',
      profileUrl: 'https://www.facebook.com/sugpage',
      profileType: 'page',
      source: 'suggested',
      leadType: 'procurement',
      confidence: 0.7,
      signals: [{ type: 'mutual_friends', text: '9 mutual friends' }],
    }],
  });
  assert.equal(result.source, 'suggested');
  assert.equal(result.people[0].source, 'suggested');
  assert.equal(result.people[0].profileType, 'page');
  assert.equal(result.people[0].leadType, 'procurement');
  assert.equal(result.people[0].signals[0].type, 'mutual_friends');
});

test('buildAnalysisResult: blacklist entries are deduped and capped', () => {
  const result = buildAnalysisResult({
    blacklist: [
      { entryType: 'profile', entryUrl: 'https://www.facebook.com/profile.php?id=1', entryName: 'A', count: 3 },
      { entryType: 'profile', entryUrl: 'https://www.facebook.com/profile.php?id=1', entryName: 'A', count: 5 },
      { entryType: 'profile', entryUrl: 'https://www.facebook.com/b', entryName: null, count: 4 },
      { entryType: 'profile', entryUrl: '', count: 9 },
      null,
    ],
  });
  assert.deepEqual(result.blacklist, [
    { entryType: 'profile', entryUrl: 'https://www.facebook.com/profile.php?id=1', entryName: 'A', count: 3 },
    { entryType: 'profile', entryUrl: 'https://www.facebook.com/b', entryName: null, count: 4 },
  ]);
});

test('cleanInline: strips zero-width spaces and collapses whitespace', () => {
  assert.equal(cleanInline('  John​  Autos \n Lagos '), 'John Autos Lagos');
});

test('buildAnalysisResult: review candidates are deduped, capped and trimmed to 3 posts', () => {
  const posts = Array.from({ length: 5 }, (_, i) => ({ url: `https://x/${i}`, text: `post ${i}`, postedAt: null }));
  const result = buildAnalysisResult({
    review: [
      { uid: 'u1', name: 'A', profileUrl: 'https://www.facebook.com/a', source: 'following', posts },
      { uid: 'u1', name: 'A dup', profileUrl: 'https://www.facebook.com/a', source: 'following' },
      { uid: 'u2', profileUrl: 'https://www.facebook.com/b', source: 'friends', posts: [] },
      { uid: '', profileUrl: 'https://www.facebook.com/c' },
    ],
  });
  assert.equal(result.review.length, 2);
  assert.equal(result.review[0].uid, 'u1');
  assert.equal(result.review[0].posts.length, 3);
  assert.equal(result.review[1].uid, 'u2');
});

test('looksLikeChinaExporter: Chinese exporters are exempt from the blacklist', () => {
  assert.equal(looksLikeChinaExporter({ countryCode: 'CN', texts: [] }), true);
  assert.equal(looksLikeChinaExporter({ texts: ['二手车出口，广州现车'] }), true);
  assert.equal(
    looksLikeChinaExporter({ texts: ['Guangzhou used car exporter, low price'] }),
    true,
  );
  assert.equal(
    looksLikeChinaExporter({ texts: ['Toyota Camry for sale in Lagos'] }),
    false,
  );
  assert.equal(looksLikeChinaExporter({ countryCode: 'NG', texts: ['import from china'] }), false);
});
