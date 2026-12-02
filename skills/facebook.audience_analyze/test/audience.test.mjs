// Fixture-driven + mock-SDK coverage for facebook.audience_analyze.
//
// Covers the behaviours the server depends on:
//   - source=following|friends|both dedup (first list wins)
//   - 30-day window (execute-level and pure-function boundary)
//   - deterministic classification / output ordering
//   - unknown / no-signal / unavailable skipping
//   - maxPeople cap
//   - need_human on login wall / checkpoint / risk-control
//   - no Facebook write actions (click / like / follow / add friend / submit)
//   - manifest + skill output fields match the server ingest DTOs
//
// The mock SDK never touches a browser or the network.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildAnalysisResult,
  classifyPerson,
  isWithinWindow,
  normalizePerson,
} from '../src/params.mjs';
import { execute, version } from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_SOURCE = path.join(SKILL_DIR, 'src', 'skill.mjs');
const MANIFEST_PATH = path.join(SKILL_DIR, 'manifest.json');
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'audience-sample.json');
const SERVER_SERVICE_GO = process.env.OPS_SOCIAL_SERVICE_GO
  ?? path.resolve(HERE, '../../../../automation/server/internal/service/social/service.go');

const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Mock runner SDK                                                     */
/* ------------------------------------------------------------------ */

class FakeSkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

class FakeAbortError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

const WRITE_METHODS = [
  'click', 'dblclick', 'fill', 'type', 'press', 'tap', 'submit', 'check',
  'uncheck', 'selectOption', 'hover', 'dragAndDrop', 'setInputFiles',
];

const DEFAULT_SESSION = Object.freeze({
  hasFeed: true,
  checkpoint: false,
  loginForm: false,
  loginText: false,
  unavailable: false,
  blocked: false,
  emptyList: false,
});

function slugOf(url) {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    return '';
  }
}

/**
 * Builds a fake ctx/sdk/page trio that follows the skill's read-only calls.
 * opts:
 *   listCandidates(kind) -> [{href,text}]
 *   headerFor(url)       -> {name,headline,links}
 *   postsFor(url,round)  -> [{hrefs,text,postedAt}]
 *   session(url|kind)    -> session state object
 *   loginWall            -> land every goto on /login
 */
function makeHarness(opts = {}) {
  const calls = [];
  const writes = [];
  const logs = [];
  const progressUpdates = [];
  let currentUrl = 'about:blank';
  let listKind = null;
  const postRounds = new Map();
  const suggestedRounds = new Map();

  const sessionFor = (url) => {
    if (typeof opts.session === 'function') return opts.session(url);
    return opts.session ?? DEFAULT_SESSION;
  };

  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      if (opts.gotoError && opts.gotoError(url)) {
        // Mimic Playwright: the thrown error embeds the full page URL.
        throw new Error(`page.goto: net::ERR_CONNECTION_CLOSED at ${url}`);
      }
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2Fme' : url;
      try {
        const pathname = new URL(currentUrl).pathname;
        if (pathname.endsWith('/following')) listKind = 'following';
        else if (pathname.endsWith('/friends')) listKind = 'friends';
        else listKind = null;
      } catch {
        listKind = null;
      }
      return undefined;
    },
    url() {
      return currentUrl;
    },
    async waitForSelector() {
      calls.push({ kind: 'waitForSelector' });
    },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : '';
      calls.push({ kind: 'evaluate', name });
      if (name === 'extractListCandidates') {
        return opts.listCandidates ? opts.listCandidates(listKind) : [];
      }
      if (name === 'extractSuggestedCandidates') {
        const round = suggestedRounds.get(currentUrl) ?? 0;
        suggestedRounds.set(currentUrl, round + 1);
        return opts.suggestedCandidates ? opts.suggestedCandidates(currentUrl, round) : [];
      }
      if (name === 'extractProfileHeader') {
        return opts.headerFor
          ? opts.headerFor(currentUrl)
          : { name: null, headline: '', links: [] };
      }
      if (name === 'extractProfilePosts') {
        const round = postRounds.get(currentUrl) ?? 0;
        postRounds.set(currentUrl, round + 1);
        return opts.postsFor ? opts.postsFor(currentUrl, round, arg) : [];
      }
      const source = String(fn);
      if (/loginForm|checkpoint|emptyList/.test(source)) return sessionFor(currentUrl);
      // Constant height: after one productive round the scroll loop goes idle
      // and exits after IDLE_ROUNDS instead of running 60 rounds.
      if (/scrollHeight/.test(source)) return 4000;
      if (/scrollBy/.test(source)) return undefined;
      return undefined;
    },
  };

  for (const method of WRITE_METHODS) {
    page[method] = (...args) => {
      writes.push({ method, args });
    };
  }
  page.keyboard = {
    press: (...args) => writes.push({ method: 'keyboard.press', args }),
    down: (...args) => writes.push({ method: 'keyboard.down', args }),
    up: (...args) => writes.push({ method: 'keyboard.up', args }),
  };

  const handle = {
    page,
    async close() {
      calls.push({ kind: 'close' });
    },
  };

  const sdk = {
    SkillError: FakeSkillError,
    AbortError: FakeAbortError,
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    ensureProfileDir: () => '/tmp/fake-facebook-profile',
    launchChrome: () => Promise.resolve(handle),
  };

  const ctx = {
    sdk,
    signal: new AbortController().signal,
    timeoutMs: 600000,
    log: (level, message) => logs.push({ level, message: String(message) }),
    progress: (percent, note) => progressUpdates.push({ percent, note: String(note) }),
  };

  return { ctx, calls, writes, logs, progressUpdates, page };
}

function recentIso(hoursAgo = 2) {
  return new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
}

function dealerProfile(slug, { headline = 'Car dealer in Lagos | Tokunbo cars' } = {}) {
  return {
    headline,
    posts: [{
      url: `https://www.facebook.com/${slug}/posts/1`,
      text: '2019 Toyota Camry for sale, price N8,500,000',
      postedAt: recentIso(),
    }],
  };
}

function profileHarness(profiles, listCandidates, extra = {}) {
  return makeHarness({
    listCandidates,
    headerFor: (url) => {
      const slug = slugOf(url);
      const profile = profiles[slug];
      return {
        name: profile?.name ?? slug,
        headline: profile?.headline ?? '',
        links: [],
      };
    },
    postsFor: (url, round) => {
      const slug = slugOf(url);
      const profile = profiles[slug];
      if (!profile || round > 0) return [];
      return profile.posts.map((post) => ({
        hrefs: [post.url],
        text: post.text,
        postedAt: post.postedAt,
      }));
    },
    ...extra,
  });
}

/* ------------------------------------------------------------------ */
/* source + dedup                                                      */
/* ------------------------------------------------------------------ */

test('manifest.version matches the module version', async () => {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.version, version);
});

test('execute: source=following|friends|both dedupes by profileUrl, first list wins', async () => {
  const profiles = {
    alpha: { ...dealerProfile('alpha'), name: 'Alpha' },
    bravo: { ...dealerProfile('bravo'), name: 'Bravo' },
    charlie: { ...dealerProfile('charlie'), name: 'Charlie' },
  };
  const listCandidates = (kind) => {
    if (kind === 'following') {
      return [{ href: '/alpha', text: 'Alpha Follow' }, { href: '/bravo', text: 'Bravo Follow' }];
    }
    if (kind === 'friends') {
      return [{ href: '/bravo', text: 'Bravo Friend' }, { href: '/charlie', text: 'Charlie Friend' }];
    }
    return [];
  };

  const following = await execute({
    params: { source: 'following', maxPeople: 10 },
    ctx: profileHarness(profiles, listCandidates).ctx,
  });
  assert.deepEqual(following.people.map((p) => p.uid), ['alpha', 'bravo']);

  const friends = await execute({
    params: { source: 'friends', maxPeople: 10 },
    ctx: profileHarness(profiles, listCandidates).ctx,
  });
  assert.deepEqual(friends.people.map((p) => p.uid), ['bravo', 'charlie']);

  const bothHarness = profileHarness(profiles, listCandidates);
  const both = await execute({
    params: { source: 'both', maxPeople: 10 },
    ctx: bothHarness.ctx,
  });
  assert.deepEqual(both.people.map((p) => p.uid), ['alpha', 'bravo', 'charlie']);
  assert.equal(new Set(both.people.map((p) => p.uid)).size, both.people.length);
  // bravo appears in both lists but keeps the first (following) source.
  assert.equal(both.people.find((p) => p.uid === 'bravo').source, 'following');
  // ...and is only opened once.
  const bravoGotos = bothHarness.calls.filter(
    (call) => call.kind === 'goto' && call.url.includes('/bravo'),
  );
  assert.equal(bravoGotos.length, 1);
  const listGotos = bothHarness.calls.filter((call) => call.kind === 'goto').map((c) => c.url);
  assert.ok(listGotos.some((url) => url.endsWith('/me/following')));
  assert.ok(listGotos.some((url) => url.endsWith('/me/friends')));
});

/* ------------------------------------------------------------------ */
/* fixture-driven skill.mjs coverage (list / both / need_human / read-only) */
/* ------------------------------------------------------------------ */

const HARNESS_FIXTURE_PATH = path.join(HERE, 'fixtures', 'skill-harness.json');

async function fixtureHarness(extra = {}) {
  const fixture = JSON.parse(await readFile(HARNESS_FIXTURE_PATH, 'utf8'));
  const profiles = {};
  for (const [slug, profile] of Object.entries(fixture.profiles)) {
    profiles[slug] = {
      name: profile.name,
      headline: profile.headline,
      posts: [{
        url: `https://www.facebook.com/${slug}/posts/1`,
        text: profile.postText,
        postedAt: recentIso(profile.postedAgoHours ?? 2),
      }],
    };
  }
  const listCandidates = (kind) => (fixture[kind] ?? []).map((item) => ({ ...item }));
  return { fixture, harness: profileHarness(profiles, listCandidates, extra) };
}

test('fixture: source=following reads only the following list', async () => {
  const { harness } = await fixtureHarness();
  const result = await execute({ params: { source: 'following', maxPeople: 10 }, ctx: harness.ctx });
  assert.deepEqual(result.people.map((p) => p.uid).sort(), ['alpha', 'bravo']);
});

test('fixture: source=both merges lists and dedupes the shared profile', async () => {
  const { harness } = await fixtureHarness();
  const result = await execute({ params: { source: 'both', maxPeople: 10 }, ctx: harness.ctx });
  assert.deepEqual(result.people.map((p) => p.uid).sort(), ['alpha', 'bravo', 'charlie']);
  const bravoOpens = harness.calls.filter(
    (call) => call.kind === 'goto' && call.url.includes('/bravo'),
  );
  assert.equal(bravoOpens.length, 1, 'shared profile should be opened once');
});

test('fixture: both + one unavailable list raises need_human, not silent success', async () => {
  const { harness } = await fixtureHarness({
    session: (url) => (
      url.includes('/me/friends')
        ? { ...DEFAULT_SESSION, unavailable: true }
        : DEFAULT_SESSION
    ),
  });
  await assert.rejects(
    execute({ params: { source: 'both', maxPeople: 10 }, ctx: harness.ctx }),
    (error) => {
      assert.ok(error instanceof FakeSkillError, `expected SkillError, got ${error?.name}`);
      assert.equal(error.code, 'need_human');
      assert.match(error.message, /friends/);
      assert.match(error.message, /unavailable/);
      return true;
    },
  );
});

test('fixture: both success performs no write action', async () => {
  const { harness } = await fixtureHarness();
  const result = await execute({ params: { source: 'both', maxPeople: 10 }, ctx: harness.ctx });
  assert.ok(result.people.length >= 2);
  assert.deepEqual(harness.writes, [], `write methods were invoked: ${JSON.stringify(harness.writes)}`);
});

test('execute: 30-day window drops old posts into skipped(no_signal)', async () => {
  const old = {
    name: 'Old Buyer',
    headline: 'Photographer',
    posts: [{
      url: 'https://www.facebook.com/oldone/posts/1',
      text: 'Looking for a clean Corolla 2016, budget 8m',
      postedAt: new Date(Date.now() - 31 * DAY_MS).toISOString(),
    }],
  };
  const fresh = { ...dealerProfile('fresh'), name: 'Fresh Dealer' };
  const harness = profileHarness(
    { oldone: old, fresh },
    (kind) => (kind === 'following'
      ? [{ href: '/oldone', text: 'Old Buyer' }, { href: '/fresh', text: 'Fresh Dealer' }]
      : []),
  );

  const result = await execute({ params: { source: 'following', xDays: 30 }, ctx: harness.ctx });
  assert.deepEqual(result.people.map((p) => p.uid), ['fresh']);
  assert.ok(
    result.skipped.some(
      (entry) => entry.target === 'https://www.facebook.com/oldone' && entry.reason === 'no_signal',
    ),
    `old profile should be skipped as no_signal: ${JSON.stringify(result.skipped)}`,
  );
});

test('isWithinWindow: exact 30-day boundary is inside, one millisecond older is not', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  assert.equal(isWithinWindow(new Date(now.getTime() - 30 * DAY_MS), 30, now), true);
  assert.equal(isWithinWindow(new Date(now.getTime() - 30 * DAY_MS - 1), 30, now), false);
  // Small future clock skew is tolerated; a far-future timestamp is not.
  assert.equal(isWithinWindow(new Date(now.getTime() + 30 * 60 * 1000), 30, now), true);
  assert.equal(isWithinWindow(new Date(now.getTime() + 2 * 60 * 60 * 1000), 30, now), false);
});

/* ------------------------------------------------------------------ */
/* determinism + skipping                                              */
/* ------------------------------------------------------------------ */

test('classifyPerson: fixture classification is deterministic', async () => {
  const fixture = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
  const now = new Date(fixture.now);
  for (const person of fixture.people) {
    const args = { headline: person.headline, posts: person.posts, xDays: fixture.xDays, now };
    const first = classifyPerson(args);
    const second = classifyPerson(args);
    assert.deepEqual(second, first, `${person.uid} classification is not deterministic`);
  }
});

test('buildAnalysisResult: identical input yields identical output regardless of order', async () => {
  const fixture = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
  const now = new Date(fixture.now);
  const people = fixture.people.map((person) => {
    const classification = classifyPerson({
      headline: person.headline, posts: person.posts, xDays: fixture.xDays, now,
    });
    return { ...person, ...classification };
  });

  const forward = buildAnalysisResult({ xDays: fixture.xDays, people });
  const reversed = buildAnalysisResult({ xDays: fixture.xDays, people: [...people].reverse() });
  assert.deepEqual(reversed, forward);

  const withSkipped = buildAnalysisResult({
    xDays: fixture.xDays,
    people,
    skipped: [
      { stage: 'person', target: 'z', reason: 'no_signal' },
      { stage: 'person', target: 'a', reason: 'no_signal' },
      { stage: 'person', target: 'a', reason: 'no_signal' },
    ],
  });
  assert.deepEqual(withSkipped.skipped.map((e) => e.target), ['a', 'z']);
});

test('execute: unknown/no-signal people are skipped, not fabricated', async () => {
  const neutral = {
    name: 'Sunset Lover',
    headline: 'Beautiful sunsets and good food',
    posts: [{
      url: 'https://www.facebook.com/neutral/posts/1',
      text: 'Nice weather today at the beach',
      postedAt: recentIso(),
    }],
  };
  const harness = profileHarness(
    { neutral },
    (kind) => (kind === 'following' ? [{ href: '/neutral', text: 'Sunset Lover' }] : []),
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });
  assert.deepEqual(result.people, []);
  assert.ok(result.skipped.some(
    (entry) => entry.target === 'https://www.facebook.com/neutral' && entry.reason === 'no_signal',
  ));
});

test('execute: unavailable profile is skipped as profile_unavailable', async () => {
  const profile = { ...dealerProfile('hidden'), name: 'Hidden' };
  const harness = profileHarness(
    { hidden: profile },
    (kind) => (kind === 'following' ? [{ href: '/hidden', text: 'Hidden' }] : []),
    {
      session: (url) => (
        url.includes('/hidden') ? { ...DEFAULT_SESSION, unavailable: true } : DEFAULT_SESSION
      ),
    },
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });
  assert.deepEqual(result.people, []);
  assert.ok(result.skipped.some(
    (entry) => entry.target === 'https://www.facebook.com/hidden' && entry.reason === 'profile_unavailable',
  ));
});

test('execute: maxPeople caps both the list read and the profiles opened', async () => {
  const profiles = {
    alpha: dealerProfile('alpha'),
    bravo: dealerProfile('bravo'),
    charlie: dealerProfile('charlie'),
  };
  const harness = profileHarness(
    profiles,
    (kind) => (kind === 'following'
      ? [
        { href: '/alpha', text: 'Alpha' },
        { href: '/bravo', text: 'Bravo' },
        { href: '/charlie', text: 'Charlie' },
      ]
      : []),
  );
  const result = await execute({ params: { source: 'following', maxPeople: 2 }, ctx: harness.ctx });
  assert.equal(result.people.length, 2);
  assert.equal(result.scanned, 2);
  const profileGotos = harness.calls.filter(
    (call) => call.kind === 'goto'
      && /\/alpha|\/bravo|\/charlie/.test(call.url),
  );
  assert.equal(profileGotos.length, 2);
});

/* ------------------------------------------------------------------ */
/* source=suggested                                                    */
/* ------------------------------------------------------------------ */

function suggestedCard(slug, name, mutual) {
  return {
    href: `/${slug}`,
    text: name,
    cardText: `${name} ${mutual} mutual friends Add friend`,
  };
}

test('execute: source=suggested reads /friends/ + home, dedupes uid and adds mutual_friends', async () => {
  const profiles = {
    sugalpha: { ...dealerProfile('sugalpha'), name: 'Alpha Dealer' },
    sugbravo: { ...dealerProfile('sugbravo'), name: 'Bravo Dealer' },
    sugcharlie: { ...dealerProfile('sugcharlie'), name: 'Charlie Dealer' },
  };
  const harness = profileHarness(profiles, () => [], {
    suggestedCandidates: (url) => {
      const alpha = suggestedCard('sugalpha', 'Alpha Dealer', 12);
      if (url.endsWith('/friends/')) {
        return [alpha, suggestedCard('sugbravo', 'Bravo Dealer', 3)];
      }
      return [alpha, suggestedCard('sugcharlie', 'Charlie Dealer', 4)];
    },
  });

  const result = await execute({ params: { source: 'suggested', maxPeople: 10 }, ctx: harness.ctx });
  assert.equal(result.source, 'suggested');
  assert.deepEqual(result.people.map((p) => p.uid).sort(), ['sugalpha', 'sugbravo', 'sugcharlie']);
  assert.ok(result.people.every((person) => person.source === 'suggested'));

  const alpha = result.people.find((person) => person.uid === 'sugalpha');
  assert.equal(alpha.signals[0].type, 'mutual_friends');
  assert.equal(alpha.signals[0].text, '12 mutual friends');

  // Shared by both entry points: opened exactly once.
  const alphaGotos = harness.calls.filter(
    (call) => call.kind === 'goto' && call.url.includes('/sugalpha'),
  );
  assert.equal(alphaGotos.length, 1);

  const visited = harness.calls.filter((call) => call.kind === 'goto').map((call) => call.url);
  assert.ok(visited.includes('https://www.facebook.com/friends/'));
  assert.ok(visited.includes('https://www.facebook.com/'));
  assert.deepEqual(harness.writes, []);
});

test('execute: source=suggested honours minMutualFriends', async () => {
  const profiles = {
    sugalpha: { ...dealerProfile('sugalpha'), name: 'Alpha Dealer' },
    sugbravo: { ...dealerProfile('sugbravo'), name: 'Bravo Dealer' },
  };
  const harness = profileHarness(profiles, () => [], {
    suggestedCandidates: () => [
      suggestedCard('sugalpha', 'Alpha Dealer', 12),
      suggestedCard('sugbravo', 'Bravo Dealer', 3),
    ],
  });
  const result = await execute({
    params: { source: 'suggested', minMutualFriends: 5, maxPeople: 10 },
    ctx: harness.ctx,
  });
  assert.deepEqual(result.people.map((p) => p.uid), ['sugalpha']);
  assert.ok(result.skipped.some(
    (entry) => entry.target === 'https://www.facebook.com/sugbravo'
      && entry.reason === 'below_min_mutual_friends',
  ));
});

test('execute: source=suggested skips pages unless includeSuggestedPages=true', async () => {
  const profiles = {
    sugalpha: { ...dealerProfile('sugalpha'), name: 'Alpha Dealer' },
    sugpage: {
      name: 'Lagos Auto Hub',
      headline: 'Car dealership | cars for sale',
      posts: [{ url: 'https://www.facebook.com/sugpage/posts/1', text: 'Cars available, ask for price', postedAt: recentIso() }],
    },
  };
  const pageCard = {
    href: '/sugpage',
    text: 'Lagos Auto Hub',
    cardText: 'Lagos Auto Hub Page · Car Dealership 12K followers Like',
  };
  const make = (extra = {}) => profileHarness(profiles, () => [], {
    suggestedCandidates: () => [suggestedCard('sugalpha', 'Alpha Dealer', 8), pageCard],
    ...extra,
  });

  const withoutPages = await execute({
    params: { source: 'suggested', maxPeople: 10 },
    ctx: make().ctx,
  });
  assert.deepEqual(withoutPages.people.map((p) => p.uid), ['sugalpha']);
  assert.ok(withoutPages.skipped.some(
    (entry) => entry.target === 'https://www.facebook.com/sugpage' && entry.reason === 'page_excluded',
  ));

  const withPages = await execute({
    // Pages have no mutual friends; minMutualFriends must not filter them out.
    params: {
      source: 'suggested', includeSuggestedPages: true, minMutualFriends: 5, maxPeople: 10,
    },
    ctx: make().ctx,
  });
  const page = withPages.people.find((person) => person.uid === 'sugpage');
  assert.ok(page, `expected suggested page, got ${JSON.stringify(withPages.people.map((p) => p.uid))}`);
  assert.equal(page.profileType, 'page');
  assert.equal(page.source, 'suggested');
});

test('execute: source=suggested skips already-followed uids when excludeExisting=true', async () => {
  const profiles = {
    sugalpha: { ...dealerProfile('sugalpha'), name: 'Alpha Dealer' },
    sugbravo: { ...dealerProfile('sugbravo'), name: 'Bravo Dealer' },
  };
  const make = (extra = {}) => profileHarness(
    profiles,
    (kind) => (kind === 'following' ? [{ href: '/sugalpha', text: 'Alpha Dealer' }] : []),
    {
      suggestedCandidates: () => [
        suggestedCard('sugalpha', 'Alpha Dealer', 12),
        suggestedCard('sugbravo', 'Bravo Dealer', 12),
      ],
      ...extra,
    },
  );

  const harness = make();
  const result = await execute({ params: { source: 'suggested', maxPeople: 10 }, ctx: harness.ctx });
  assert.deepEqual(result.people.map((p) => p.uid), ['sugbravo']);
  assert.ok(result.skipped.some(
    (entry) => entry.target === 'https://www.facebook.com/sugalpha' && entry.reason === 'existing',
  ));

  const keepExisting = make();
  const all = await execute({
    params: { source: 'suggested', excludeExisting: false, maxPeople: 10 },
    ctx: keepExisting.ctx,
  });
  assert.deepEqual(all.people.map((p) => p.uid).sort(), ['sugalpha', 'sugbravo']);
  // excludeExisting=false never reads the following/friends lists.
  assert.equal(
    keepExisting.calls.some((call) => call.kind === 'goto' && /\/me\/(?:following|friends)/.test(call.url)),
    false,
  );
});

/* ------------------------------------------------------------------ */
/* need_human + read-only                                              */
/* ------------------------------------------------------------------ */

test('execute: login wall raises need_human without attempting a login', async () => {
  const harness = makeHarness({ loginWall: true, listCandidates: () => [] });
  await assert.rejects(
    execute({ params: { source: 'following' }, ctx: harness.ctx }),
    (error) => {
      assert.ok(error instanceof FakeSkillError, `expected SkillError, got ${error?.name}`);
      assert.equal(error.code, 'need_human');
      return true;
    },
  );
  assert.deepEqual(harness.writes, []);
});

test('execute: checkpoint raises need_human', async () => {
  const harness = makeHarness({
    listCandidates: () => [],
    session: () => ({ ...DEFAULT_SESSION, hasFeed: false, checkpoint: true }),
  });
  await assert.rejects(
    execute({ params: { source: 'following' }, ctx: harness.ctx }),
    (error) => error?.code === 'need_human',
  );
  assert.deepEqual(harness.writes, []);
});

test('execute: risk-control notice raises need_human', async () => {
  const harness = makeHarness({
    listCandidates: () => [],
    session: () => ({ ...DEFAULT_SESSION, blocked: true }),
  });
  await assert.rejects(
    execute({ params: { source: 'following' }, ctx: harness.ctx }),
    (error) => error?.code === 'need_human',
  );
});

test('execute: performs no click/like/follow/add-friend/submit calls', async () => {
  const profiles = { alpha: dealerProfile('alpha') };
  const harness = profileHarness(
    profiles,
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: 'Alpha' }] : []),
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });
  assert.equal(result.people.length, 1);
  assert.deepEqual(harness.writes, [], `write methods were invoked: ${JSON.stringify(harness.writes)}`);

  // Static guard: the skill source must never call a browser write action.
  const source = await readFile(SKILL_SOURCE, 'utf8');
  for (const pattern of [
    /\.click\s*\(/,
    /\.dblclick\s*\(/,
    /\.fill\s*\(/,
    /\.type\s*\(/,
    /\.press\s*\(/,
    /keyboard\./,
    /\.submit\s*\(/,
  ]) {
    assert.equal(pattern.test(source), false, `skill.mjs contains a write-capable call: ${pattern}`);
  }
});

/* ------------------------------------------------------------------ */
/* R-06 optional person fields                                         */
/* ------------------------------------------------------------------ */

test('execute: emits language/contact from already-scraped headline and posts', async () => {
  const profiles = {
    alpha: {
      name: 'Alpha Contact Dealer',
      headline: 'Car dealer in Lagos | WhatsApp +234 803 123 4567 | sales@example.com',
      posts: [{
        url: 'https://www.facebook.com/alpha/posts/1',
        text: 'Call +2348099999999 for the 2019 Toyota Camry, VIN LVGDA46A9MG123456',
        postedAt: recentIso(),
      }],
    },
  };
  const harness = profileHarness(
    profiles,
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: 'Alpha' }] : []),
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });

  assert.equal(result.people.length, 1);
  const person = result.people[0];
  assert.equal(person.language, 'en');
  assert.deepEqual(person.contact, {
    phone: '+2348099999999',
    whatsapp: '+2348031234567',
    email: 'sales@example.com',
  });
  // Years/VINs never leak into contact.
  assert.equal(JSON.stringify(person.contact).includes('2019'), false);
  assert.equal(JSON.stringify(person.contact).includes('LVGDA'), false);
});

test('execute: omits contact when the scraped text has no contact details', async () => {
  const profiles = {
    alpha: {
      name: 'Alpha Dealer',
      headline: 'Auto dealer | cars for sale',
      posts: [{
        url: 'https://www.facebook.com/alpha/posts/1',
        text: '2019 Honda Accord available, price N6,200,000',
        postedAt: recentIso(),
      }],
    },
  };
  const harness = profileHarness(
    profiles,
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: 'Alpha' }] : []),
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });

  assert.equal(result.people.length, 1);
  assert.equal('contact' in result.people[0], false);
  assert.equal(result.people[0].language, 'en');
});

/* ------------------------------------------------------------------ */
/* PII: progress / logs never expose names or profile URLs             */
/* ------------------------------------------------------------------ */

function assertNoPersonPii(harness, { name, profileSlug }) {
  const lines = [
    ...harness.logs.map((entry) => entry.message),
    ...harness.progressUpdates.map((entry) => entry.note),
  ].join('\n');
  assert.equal(
    lines.toLowerCase().includes(profileSlug.toLowerCase()),
    false,
    `progress/logs leaked the profile path ${profileSlug}:\n${lines}`,
  );
  assert.equal(
    lines.includes(name),
    false,
    `progress/logs leaked the person name ${name}:\n${lines}`,
  );
}

test('execute: progress and logs never contain a person name or profile URL', async () => {
  const name = 'Alpha Secret Dealer';
  const harness = profileHarness(
    { alpha: { ...dealerProfile('alpha'), name } },
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: name }] : []),
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });
  assert.equal(result.people.length, 1);
  assertNoPersonPii(harness, { name, profileSlug: '/alpha' });
  // The hash label is still useful for debugging and is not the URL.
  assert.ok(harness.progressUpdates.some((entry) => /profile #1 \([0-9a-f]{10}\)/.test(entry.note)));
});

test('execute: a page-load error is scrubbed before it reaches logs', async () => {
  const name = 'Broken Profile Person';
  const harness = profileHarness(
    { alpha: { ...dealerProfile('alpha'), name } },
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: name }] : []),
    { gotoError: (url) => url.includes('/alpha') },
  );
  const result = await execute({ params: { source: 'following' }, ctx: harness.ctx });
  assert.deepEqual(result.people, []);
  assert.ok(
    result.skipped.some((entry) => entry.reason === 'analyze_failed'),
    `expected analyze_failed, got ${JSON.stringify(result.skipped)}`,
  );
  const warnings = harness.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.message);
  assert.ok(warnings.some((line) => line.includes('could not analyze')), warnings.join('\n'));
  assertNoPersonPii(harness, { name, profileSlug: '/alpha' });
  // Playwright would have quoted the profile URL; the scrubber replaces it.
  assert.ok(warnings.some((line) => line.includes('[url]')), warnings.join('\n'));
});

test('execute: a need_human error on one profile does not embed its URL', async () => {
  const name = 'Checkpoint Person';
  const harness = profileHarness(
    { alpha: { ...dealerProfile('alpha'), name } },
    (kind) => (kind === 'following' ? [{ href: '/alpha', text: name }] : []),
    {
      session: (url) => (
        url.includes('/alpha')
          ? { ...DEFAULT_SESSION, hasFeed: false, checkpoint: true }
          : DEFAULT_SESSION
      ),
    },
  );
  await assert.rejects(
    execute({ params: { source: 'following' }, ctx: harness.ctx }),
    (error) => {
      assert.ok(error instanceof FakeSkillError);
      assert.equal(error.code, 'need_human');
      assert.equal(error.message.toLowerCase().includes('/alpha'), false, error.message);
      assert.equal(error.message.includes(name), false, error.message);
      return true;
    },
  );
  assertNoPersonPii(harness, { name, profileSlug: '/alpha' });
});

/* ------------------------------------------------------------------ */
/* contract: skill output == server ingest DTO                         */
/* ------------------------------------------------------------------ */

function goStructTags(source, structName) {
  const match = source.match(new RegExp(`type ${structName} struct \\{([\\s\\S]*?)\\n\\}`));
  if (!match) return null;
  return [...match[1].matchAll(/json:"([^"]+)"/g)]
    .map((entry) => entry[1].split(',')[0])
    .filter((tag) => tag && tag !== '-');
}

test('contract: manifest people fields and skill output match server DTOs', async (t) => {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8'));
  const fixture = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
  const now = new Date(fixture.now);

  const peopleOutput = manifest.outputs.find((entry) => entry.name === 'people');
  assert.ok(peopleOutput, 'manifest must declare a people output');
  const manifestPeopleFields = peopleOutput.type
    .match(/\{([^}]+)\}/)[1]
    .split(',')
    .map((field) => field.split(':')[0].trim());

  const built = fixture.people
    .map((person) => ({
      ...person,
      ...classifyPerson({
        headline: person.headline, posts: person.posts, xDays: fixture.xDays, now,
      }),
    }))
    .filter((person) => person.leadType);
  const result = buildAnalysisResult({ xDays: fixture.xDays, people: built });
  assert.ok(result.people.length > 0, 'fixture should produce at least one classified person');

  const signalPerson = normalizePerson({
    uid: 'contract',
    leadType: 'dealer',
    confidence: 0.7,
    actions: [{ action: 'follow', scope: 'following', status: 'observed', note: 'read-only' }],
  });
  const resultKeys = Object.keys(result);
  const outputPersonKeys = Object.keys(result.people[0]);
  const signalKeys = Object.keys(result.people[0].signals[0]);
  const postKeys = Object.keys(result.people[0].posts[0]);
  const actionKeys = Object.keys(signalPerson.actions[0]);
  const skipped = buildAnalysisResult({
    xDays: fixture.xDays,
    people: built,
    skipped: [{ stage: 'person', target: 'x', reason: 'no_signal' }],
  }).skipped[0];

  let serverSource;
  try {
    serverSource = await readFile(SERVER_SERVICE_GO, 'utf8');
  } catch {
    t.skip(`server DTO source not found at ${SERVER_SERVICE_GO}`);
    return;
  }

  const personTags = goStructTags(serverSource, 'PersonInput');
  const postTags = goStructTags(serverSource, 'PostInput');
  const signalTags = goStructTags(serverSource, 'SignalInput');
  const actionTags = goStructTags(serverSource, 'ActionInput');
  const skippedTags = goStructTags(serverSource, 'SkippedInput');
  const ingestTags = goStructTags(serverSource, 'IngestInput');
  for (const [name, tags] of Object.entries({
    PersonInput: personTags,
    PostInput: postTags,
    SignalInput: signalTags,
    ActionInput: actionTags,
    SkippedInput: skippedTags,
    IngestInput: ingestTags,
  })) {
    assert.ok(Array.isArray(tags) && tags.length > 0, `failed to parse ${name} json tags`);
  }

  // people[]: manifest, actual output and the server share the exact key order.
  // R-06 adds optional language/contact. The server is rolling them out in
  // parallel, so the required fields are compared exactly and the optional
  // tail is only enforced once the server declares it.
  const OPTIONAL_PERSON_FIELDS = new Set(['language', 'contact', 'tags']);
  const requiredFields = (fields) => fields.filter((field) => !OPTIONAL_PERSON_FIELDS.has(field));
  assert.deepEqual(requiredFields(manifestPeopleFields), requiredFields(personTags));
  assert.deepEqual(requiredFields(outputPersonKeys), requiredFields(personTags));

  const manifestOptional = manifestPeopleFields.filter((field) => OPTIONAL_PERSON_FIELDS.has(field));
  assert.deepEqual(manifestOptional, ['language', 'contact', 'tags']);
  for (const field of outputPersonKeys.filter((key) => OPTIONAL_PERSON_FIELDS.has(key))) {
    assert.ok(manifestOptional.includes(field), `${field} missing from manifest people type`);
  }
  const serverOptional = personTags.filter((tag) => OPTIONAL_PERSON_FIELDS.has(tag));
  if (serverOptional.length > 0) {
    assert.deepEqual(
      manifestOptional.filter((field) => serverOptional.includes(field)),
      serverOptional,
    );
  }

  // signals[] and actions[] match exactly.
  assert.deepEqual(signalKeys, signalTags);
  assert.deepEqual(actionKeys, actionTags);

  // posts[]: the server also accepts an optional intentScore the skill omits;
  // every other key must line up in the same order.
  const skillPostKeys = postKeys.filter((key) => key !== 'intentScore');
  const serverPostKeys = postTags.filter((key) => key !== 'intentScore');
  assert.deepEqual(skillPostKeys, serverPostKeys);
  assert.deepEqual(postKeys, serverPostKeys);

  assert.deepEqual(Object.keys(skipped), skippedTags);

  // Top-level report: result exposes every ingest input except the run-control
  // fields the caller supplies (batchKey / maxPeople), plus site/tookMs.
  const callerSupplied = new Set(['batchKey', 'maxPeople']);
  const expectedReportKeys = ingestTags.filter((key) => !callerSupplied.has(key));
  const reportKeys = resultKeys.filter((key) => key !== 'site' && key !== 'tookMs');
  assert.deepEqual([...reportKeys].sort(), [...expectedReportKeys].sort());
});
