// Fixture + mock-adapter coverage for facebook.feed_watch.
//
// Covers the behaviours the server depends on:
//   - default read-only: like=false and dryRun=true perform no writes
//   - keywords + time window filtering and evidence
//   - like=true only writes when dryRun=false
//   - 80/day quota, author cooldown, duplicate like dedup
//   - risk-control raises need_human and stops further likes
//   - empty vs failed sources (never silently return 0)
//   - ledger actions shape and no credential logging

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LIKE_DAILY_QUOTA,
  buildLikePlan,
  dayKey,
  emptyState,
  isWithinWindow,
  keywordEvidence,
  matchKeywords,
  mergeStates,
  normalizeParams,
  normalizeState,
  parseFacebookTime,
  parsePostPermalink,
  parseSource,
  selectFeedPosts,
} from '../src/params.mjs';
import { runFeedWatch } from '../src/engine.mjs';
import { assertFinalFacebookUrl, fairScanSlice, readSources } from '../src/browser.mjs';
import { execute, id, version } from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'feed-sources.json');
const NOW = new Date('2026-11-22T12:00:00.000Z');
const KEYWORDS = ['Toyota', 'Honda', 'SUV', 'car', 'for sale'];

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

function makeCtx() {
  const logs = [];
  const sdk = {
    SkillError: FakeSkillError,
    AbortError: FakeAbortError,
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    ensureProfileDir: () => '/tmp/fake-facebook-profile',
  };
  return {
    ctx: {
      sdk,
      signal: new AbortController().signal,
      timeoutMs: 600000,
      log: (level, message) => logs.push({ level, message }),
      progress: () => {},
    },
    logs,
  };
}

function makeAdapter({ sources, like } = {}) {
  const calls = { read: [], like: [], sleeps: [] };
  const adapter = {
    async readSources(args) {
      calls.read.push(args);
      if (sources instanceof Error) throw sources;
      return typeof sources === 'function' ? sources(args) : sources;
    },
    async likePost({ post }) {
      calls.like.push(post);
      if (like) return like(post);
      return { status: 'liked' };
    },
    async sleep(ms) {
      calls.sleeps.push(ms);
    },
  };
  return { adapter, calls };
}

function options(overrides = {}) {
  const normalized = normalizeParams({
    sources: ['https://www.facebook.com/lagosdealer'],
    keywords: KEYWORDS,
    ...overrides,
  });
  // Keep the seeded state on the same UTC day as the injected clock.
  normalized.state = normalizeState(overrides.state, NOW);
  return normalized;
}

async function fixture() {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
}

function run(opts, adapter, ctx) {
  return runFeedWatch({ options: opts, ctx, adapter, now: NOW.getTime(), random: () => 0.5 });
}

function assertActionShape(action) {
  assert.deepEqual(Object.keys(action).sort(), ['action', 'at', 'scope', 'status', 'target', 'url']);
}

/* ------------------------------------------------------------------ */
/* params                                                              */
/* ------------------------------------------------------------------ */

test('identity: id and version match the package', () => {
  assert.equal(id, 'facebook.feed_watch');
  assert.equal(version, '0.1.0');
});

test('parseSource: following and facebook https sources', () => {
  assert.deepEqual(parseSource('following'), { kind: 'following', source: 'following', url: null });
  const source = parseSource('https://www.facebook.com/lagosdealer/posts/?ref=x');
  assert.equal(source.kind, 'url');
  assert.match(source.source, /^https:\/\/www\.facebook\.com\/lagosdealer\/posts/);
  assert.throws(() => parseSource('http://www.facebook.com/lagosdealer'), (error) => error.code === 'url_not_allowed');
  assert.throws(() => parseSource('https://evil.com/page'), (error) => error.code === 'url_not_allowed');
  assert.throws(() => parseSource('https://www.facebook.com/login'), (error) => error.code === 'url_not_allowed');
});

test('normalizeParams: safe defaults (dryRun=true, like=false, 7 days/50 posts/80 likes)', () => {
  const normalized = options();
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.like, false);
  assert.equal(normalized.xDays, 7);
  assert.equal(normalized.maxPosts, 50);
  assert.equal(normalized.dailyQuota, LIKE_DAILY_QUOTA);
  assert.equal(normalized.maxLikesPerRun, 20);
  assert.equal(normalized.accountRef, 'facebook-main');
  assert.equal(normalized.state.days[dayKey(NOW)].likes, 0);
});

test('normalizeParams: actions.like and top-level like are accepted; quota cannot exceed 80', () => {
  assert.equal(options({ like: true }).like, true);
  assert.equal(options({ actions: { like: true } }).like, true);
  assert.equal(options({ actions: { like: true }, like: false }).like, true);
  assert.throws(() => options({ dailyQuota: 81 }), (error) => error.code === 'invalid_params');
  assert.equal(options({ dailyQuota: 10 }).dailyQuota, 10);
  assert.throws(() => options({ dryRun: 'false' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => options({ actions: { follow: true } }),
    (error) => error.code === 'invalid_params' && /facebook\.grow/.test(error.message),
  );
});

test('normalizeKeywords: trims, dedupes and rejects empty', () => {
  assert.deepEqual(
    options({ keywords: ' Toyota, toyota , Honda ' }).keywords,
    ['Toyota', 'Honda'],
  );
  assert.deepEqual(options({ keywords: ['car', 'car', 'SUV'] }).keywords, ['car', 'SUV']);
  assert.throws(() => options({ keywords: [] }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ keywords: ['   '] }), (error) => error.code === 'invalid_params');
});

test('matchKeywords: English word boundaries, Chinese substrings', () => {
  assert.deepEqual(matchKeywords('Toyota Camry for sale', KEYWORDS), ['Toyota', 'for sale']);
  assert.deepEqual(matchKeywords('This cart is not a car', ['car']), ['car']);
  assert.deepEqual(matchKeywords('丰田凯美瑞出售', ['丰田', '出售']), ['丰田', '出售']);
  assert.deepEqual(matchKeywords('nothing here', ['Toyota']), []);
});

test('keywordEvidence: keeps a short original sentence around each hit', () => {
  const text = 'We have a Toyota Camry 2020 for sale in Lagos, price N8.5m.';
  const evidence = keywordEvidence(text, ['Toyota', 'for sale']);
  assert.equal(evidence.length, 2);
  assert.equal(evidence[0].keyword, 'Toyota');
  assert.match(evidence[0].excerpt, /Toyota Camry/);
});

test('parseFacebookTime/isWithinWindow: relative and ISO times, strict window', () => {
  assert.equal(parseFacebookTime('2 hrs ago', NOW).toISOString(), '2026-11-22T10:00:00.000Z');
  assert.equal(parseFacebookTime('3天前', NOW).toISOString(), '2026-11-19T12:00:00.000Z');
  assert.equal(parseFacebookTime('yesterday', NOW).toISOString(), '2026-11-21T12:00:00.000Z');
  assert.equal(parseFacebookTime('garbage', NOW), null);
  assert.equal(isWithinWindow('2026-11-15T12:00:00.000Z', 7, NOW), true);
  assert.equal(isWithinWindow('2026-11-15T11:59:59.000Z', 7, NOW), false);
  assert.equal(isWithinWindow('garbage', 7, NOW), false);
});

test('selectFeedPosts: window + keyword filtering, unknown times are skipped', () => {
  const posts = [
    { url: 'https://www.facebook.com/a/posts/1', text: 'Toyota Camry for sale', postedAt: '2026-11-22T10:00:00.000Z', sourceUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/a/posts/2', text: 'Weekend opening hours', postedAt: '2026-11-22T10:00:00.000Z', sourceUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/a/posts/3', text: 'Honda Accord for sale', postedAt: '2026-10-01T10:00:00.000Z', sourceUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/a/posts/4', text: 'SUV for sale', postedAt: null, sourceUrl: 'https://www.facebook.com/a' },
  ];
  const result = selectFeedPosts({ posts, keywords: KEYWORDS, xDays: 7, now: NOW, maxPosts: 50 });
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].url, 'https://www.facebook.com/a/posts/1');
  assert.deepEqual(result.posts[0].matchedKeywords, ['Toyota', 'for sale']);
  const reasons = result.skipped.map((entry) => entry.reason);
  assert.ok(reasons.includes('no_keyword'));
  assert.ok(reasons.includes('outside_window'));
  assert.ok(reasons.includes('posted_at_unknown'));
});

test('buildLikePlan: like=false is pure read; quota/author/duplicate rules', () => {
  const posts = [
    { url: 'https://www.facebook.com/a/posts/1', authorUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/a/posts/2', authorUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/b/posts/1', authorUrl: 'https://www.facebook.com/b' },
  ];
  assert.deepEqual(buildLikePlan({ posts, like: false, state: emptyState(NOW), now: NOW }).entries, []);

  const quota = { dailyLimit: 80, usedToday: 80, remaining: 0 };
  const blocked = buildLikePlan({ posts, like: true, state: emptyState(NOW), quota, now: NOW });
  assert.equal(blocked.planned, 0);
  assert.ok(blocked.entries.every((entry) => entry.reason === 'quota_exceeded'));

  const state = emptyState(NOW);
  state.liked['https://www.facebook.com/a/posts/1'] = NOW.toISOString();
  state.likedAuthors['https://www.facebook.com/b'] = NOW.toISOString();
  const deduped = buildLikePlan({
    posts,
    like: true,
    state,
    quota: { dailyLimit: 80, usedToday: 0, remaining: 80 },
    now: NOW,
  });
  const byUrl = new Map(deduped.entries.map((entry) => [entry.postUrl, entry]));
  assert.equal(byUrl.get('https://www.facebook.com/a/posts/1').reason, 'already_liked');
  assert.equal(byUrl.get('https://www.facebook.com/a/posts/2').status, 'planned');
  assert.equal(byUrl.get('https://www.facebook.com/b/posts/1').reason, 'author_cooldown');
});

/* ------------------------------------------------------------------ */
/* engine                                                              */
/* ------------------------------------------------------------------ */

test('read-only default: like=false makes no like calls and only writes read actions', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const { adapter, calls } = makeAdapter({ sources: fixtureData });
  const result = await run(options({ sources: ['https://www.facebook.com/lagosdealer', 'https://www.facebook.com/abujamotors'] }), adapter, ctx);

  assert.equal(result.status, 'dry_run');
  assert.equal(calls.like.length, 0);
  assert.ok(result.posts.length >= 2);
  assert.ok(result.posts.every((post) => post.matchedKeywords.length > 0));
  assert.equal(result.actions.filter((action) => action.action === 'like').length, 0);
  assert.equal(result.actions.filter((action) => action.action === 'read').length, 2);
  result.actions.forEach(assertActionShape);
  for (const action of result.actions) {
    assert.ok(
      ['observed', 'planned', 'done', 'failed', 'skipped'].includes(action.status),
      `ledger status must be server-compatible: ${action.status}`,
    );
  }
  assert.equal(result.state.days[dayKey(NOW)].likes, 0);
});

test('like=true + dryRun=true: plans likes but performs no write', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const { adapter, calls } = makeAdapter({ sources: fixtureData });
  const result = await run(options({ like: true, dryRun: true }), adapter, ctx);

  assert.equal(result.status, 'dry_run');
  assert.equal(calls.like.length, 0);
  const likes = result.actions.filter((action) => action.action === 'like');
  assert.ok(likes.length > 0);
  assert.ok(likes.some((action) => action.status === 'planned'));
  assert.ok(likes.every((action) => action.status === 'planned' || action.status === 'skipped'));
});

test('like=true + dryRun=false: likes matched posts, respects interval and records state', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const { adapter, calls } = makeAdapter({ sources: fixtureData });
  const result = await run(
    options({
      like: true,
      dryRun: false,
      intervalMinMs: 10000,
      intervalMaxMs: 10000,
    }),
    adapter,
    ctx,
  );

  assert.equal(result.status, 'ok');
  // Two authors: Lagos Dealer (2 matched posts, only 1 like) + Abuja Motors (1 like).
  assert.equal(calls.like.length, 2);
  assert.equal(calls.sleeps.length, 1);
  assert.equal(result.actions.filter((action) => action.action === 'like' && action.status === 'done').length, 2);
  assert.equal(result.state.days[dayKey(NOW)].likes, 2);
  assert.equal(Object.keys(result.state.liked).length, 2);
  assert.equal(Object.keys(result.state.likedAuthors).length, 2);
});

test('quota: a full 80/day blocks likes and returns partial, not success', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const state = emptyState(NOW);
  state.days[dayKey(NOW)].likes = LIKE_DAILY_QUOTA;
  const { adapter, calls } = makeAdapter({ sources: fixtureData });
  const result = await run(options({ like: true, dryRun: false, state }), adapter, ctx);

  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'quota_exceeded');
  assert.equal(calls.like.length, 0);
  const likes = result.actions.filter((action) => action.action === 'like');
  assert.ok(likes.length > 0);
  assert.ok(likes.every((action) => action.status === 'skipped'));
  assert.equal(result.state.days[dayKey(NOW)].likes, LIKE_DAILY_QUOTA);
});

test('risk-control while liking: need_human with partial result, stops further likes', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const { adapter, calls } = makeAdapter({
    sources: fixtureData,
    like: async () => ({ status: 'rate_limited', errorCode: 'rate_limited', message: 'Action blocked' }),
  });

  await assert.rejects(
    run(options({ like: true, dryRun: false }), adapter, ctx),
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.equal(error.result.status, 'need_human');
      assert.equal(error.result.needHuman, true);
      assert.ok(error.result.targets === undefined);
      assert.ok(error.result.actions.some((action) => action.action === 'like' && action.status === 'failed'));
      assert.ok(error.result.posts.length > 0);
      return true;
    },
  );
  assert.equal(calls.like.length, 1);
});

test('post_unknown while liking: need_human, reserves quota and never retries', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const { adapter, calls } = makeAdapter({
    sources: fixtureData,
    like: async () => ({ status: 'post_unknown', errorCode: 'post_unknown' }),
  });

  await assert.rejects(
    run(options({ like: true, dryRun: false }), adapter, ctx),
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.equal(error.result.errorCode, 'post_unknown');
      assert.equal(error.state.days[dayKey(NOW)].likes, 1);
      assert.ok(error.result.actions.some((action) => action.status === 'failed'));
      return true;
    },
  );
  assert.equal(calls.like.length, 1);
});

test('empty vs failed: reachable source with no posts is empty, not failed', async () => {
  const { ctx } = makeCtx();
  const { adapter } = makeAdapter({
    sources: {
      sources: [{
        source: 'https://www.facebook.com/quietpage',
        status: 'empty',
        count: 0,
        errorCode: null,
        posts: [],
      }],
    },
  });
  const result = await run(options({ sources: ['https://www.facebook.com/quietpage'] }), adapter, ctx);
  assert.equal(result.status, 'empty');
  assert.equal(result.emptyReason, 'no_posts_found');
  assert.equal(result.sources[0].status, 'empty');
});

test('empty vs failed: reachable posts with no keyword match is no_matching_posts', async () => {
  const { ctx } = makeCtx();
  const { adapter } = makeAdapter({
    sources: {
      sources: [{
        source: 'https://www.facebook.com/quietpage',
        status: 'ok',
        count: 1,
        posts: [{
          url: 'https://www.facebook.com/quietpage/posts/1',
          text: 'Weekend opening hours only',
          postedAt: '2026-11-22T10:00:00.000Z',
        }],
      }],
    },
  });
  const result = await run(options({ sources: ['https://www.facebook.com/quietpage'] }), adapter, ctx);
  assert.equal(result.status, 'empty');
  assert.equal(result.emptyReason, 'no_matching_posts');
  assert.equal(result.counts.scannedPosts, 1);
});

test('empty vs failed: all sources failed raises page_load_timeout with source details', async () => {
  const { ctx } = makeCtx();
  const { adapter } = makeAdapter({
    sources: {
      sources: [{
        source: 'https://www.facebook.com/broken',
        status: 'failed',
        count: 0,
        errorCode: 'feed_unavailable',
        posts: [],
      }],
    },
  });
  await assert.rejects(
    run(options({ sources: ['https://www.facebook.com/broken'] }), adapter, ctx),
    (error) => {
      assert.equal(error.code, 'page_load_timeout');
      assert.equal(error.result.sources[0].status, 'failed');
      return true;
    },
  );
});

test('empty vs failed: adapter returning no source summaries is a failure, not empty', async () => {
  const { ctx } = makeCtx();
  const { adapter } = makeAdapter({ sources: { sources: [] } });
  await assert.rejects(
    run(options({ sources: ['https://www.facebook.com/lagosdealer'] }), adapter, ctx),
    (error) => {
      assert.equal(error.code, 'page_load_timeout');
      assert.equal(error.result.errorCode, 'sources_unavailable');
      return true;
    },
  );
});

test('partial source failure: matched posts from healthy sources, overall partial', async () => {
  const { ctx } = makeCtx();
  const fixtureData = await fixture();
  const sources = {
    sources: [
      fixtureData.sources[0],
      {
        source: 'https://www.facebook.com/broken',
        status: 'failed',
        count: 0,
        errorCode: 'feed_unavailable',
        posts: [],
      },
    ],
  };
  const { adapter } = makeAdapter({ sources });
  const result = await run(
    options({ sources: ['https://www.facebook.com/lagosdealer', 'https://www.facebook.com/broken'] }),
    adapter,
    ctx,
  );
  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'source_unavailable');
  assert.ok(result.posts.length > 0);
  assert.equal(result.counts.sourceFailures, 1);
});

test('logs never contain password/cookie/token material; no DM/follow writes', async () => {
  const { ctx, logs } = makeCtx();
  const fixtureData = await fixture();
  const { adapter } = makeAdapter({ sources: fixtureData });
  await run(options({ like: true, dryRun: true }), adapter, ctx);

  const joined = logs.map((entry) => entry.message).join('\n');
  assert.doesNotMatch(joined, /password|cookie|token|session(id)?/i);

  for (const file of await readdir(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', file), 'utf8');
    assert.doesNotMatch(source, /document\.cookie/i, `${file} reads document.cookie`);
    assert.doesNotMatch(
      source,
      /ctx\.log\([^)]*(?:password|cookie|token)/i,
      `${file} logs a credential`,
    );
    assert.doesNotMatch(source, /addFriend|sendMessage|\/messages\//i, `${file} contains a DM/friend write`);
  }
});

test('parsePostPermalink: strips tracking params so dedup variants collapse', () => {
  const base = 'https://www.facebook.com/lagosdealer/posts/123';
  assert.equal(parsePostPermalink(`${base}?__cft__[0]=abc&mibextid=xyz`), base);
  assert.equal(parsePostPermalink('https://m.facebook.com/permalink.php?story_fbid=99&id=42&__tn__=R'),
    'https://www.facebook.com/permalink.php?story_fbid=99&id=42');
  assert.equal(parsePostPermalink(`${base}?mibextid=abc`), parsePostPermalink(base));
  assert.equal(parsePostPermalink('https://www.facebook.com/l.php?u=https%3A%2F%2Fevil.com'), null);
  assert.equal(parsePostPermalink('https://www.facebook.com/sharer/sharer.php?u=x'), null);
});

test('mergeStates: caller state cannot reset a persisted like counter', () => {
  const persisted = emptyState(NOW);
  persisted.days[dayKey(NOW)].likes = 40;
  const caller = emptyState(NOW); // caller tries to reset to 0
  const merged = mergeStates(persisted, caller, NOW);
  assert.equal(merged.days[dayKey(NOW)].likes, 40);
  assert.equal(merged.likedAuthors && Object.keys(merged.likedAuthors).length, 0);
});

test('buildLikePlan: hourly cap also blocks likes', () => {
  const posts = [
    { url: 'https://www.facebook.com/a/posts/1', authorUrl: 'https://www.facebook.com/a' },
    { url: 'https://www.facebook.com/b/posts/2', authorUrl: 'https://www.facebook.com/b' },
  ];
  const plan = buildLikePlan({
    posts,
    like: true,
    state: emptyState(NOW),
    quota: { dailyLimit: 80, usedToday: 0, hourlyLimit: 1, usedThisHour: 1 },
    now: NOW,
  });
  assert.equal(plan.planned, 0);
  assert.ok(plan.entries.every((entry) => entry.reason === 'quota_exceeded'));
});

test('assertFinalFacebookUrl: rejects off-site and shortcut redirects', () => {
  class SdkError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }
  const sdk = { SkillError: SdkError };
  assert.throws(
    () => assertFinalFacebookUrl('https://evil.example/x', sdk),
    (error) => error.code === 'url_not_allowed',
  );
  assert.throws(
    () => assertFinalFacebookUrl('https://www.facebook.com/l.php?u=https%3A%2F%2Fevil.example', sdk),
    (error) => error.code === 'url_not_allowed',
  );
  assert.throws(
    () => assertFinalFacebookUrl('https://www.facebook.com/login', sdk),
    (error) => error.code === 'need_human',
  );
  assert.doesNotThrow(() => assertFinalFacebookUrl('https://www.facebook.com/lagosdealer', sdk));
});

test('profile-dir failure releases the trusted-state lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-feed-lock-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const lockFile = path.join(
    dir, 'artifacts', 'state', 'facebook.feed_watch.facebook-main.state.lock',
  );
  try {
    const { ctx } = makeCtx();
    ctx.sdk.ensureProfileDir = () => { throw new Error('no profile'); };
    await assert.rejects(
      execute({
        params: {
          sources: ['https://www.facebook.com/lagosdealer'],
          keywords: ['car'],
          artifactDir,
        },
        ctx,
      }),
      (error) => error instanceof FakeSkillError && error.code === 'browser_launch_failed',
    );
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fairScanSlice: one verbose source cannot consume the whole scan budget', () => {
  assert.equal(fairScanSlice({
    scanBudget: 200, total: 0, maxPosts: 1, maxSources: 2, seenSources: 0,
  }), 100);
  assert.equal(fairScanSlice({
    scanBudget: 200, total: 100, maxPosts: 1, maxSources: 2, seenSources: 1,
  }), 100);
  assert.ok(fairScanSlice({
    scanBudget: 200, total: 0, maxPosts: 50, maxSources: 10, seenSources: 0,
  }) <= 50);
});

test('readSources: verbose first source does not hide a match on a later source', async () => {
  const sourceA = 'https://www.facebook.com/verbose';
  const sourceB = 'https://www.facebook.com/matcher';
  const postsA = Array.from({ length: 200 }, (_, index) => ({
    url: `${sourceA}/posts/${index + 1}`,
    author: 'Verbose',
    authorHref: null,
    text: 'nothing here',
    postedAt: '2026-11-22T07:00:00.000Z',
  }));
  const postsB = [{
    url: `${sourceB}/posts/1`,
    author: 'Matcher',
    authorHref: null,
    text: 'Toyota for sale',
    postedAt: '2026-11-22T07:00:00.000Z',
  }];

  const page = {
    current: '',
    async goto(url) { this.current = url; },
    url() { return this.current; },
    async waitForSelector() {},
    async evaluate(fn) {
      const source = String(fn);
      if (source.includes('extractFeedPosts')) {
        const posts = this.current.includes('matcher') ? postsB : postsA;
        return { posts, hasFeed: true, bodyText: 'feed' };
      }
      if (source.includes('hasFeed')) {
        return {
          hasFeed: true,
          checkpoint: false,
          loginForm: false,
          loginText: false,
          captcha: false,
          unavailable: false,
          followingEmpty: false,
          noPosts: false,
          alertText: '',
          bodyText: '',
        };
      }
      if (source.includes('scrollHeight')) return 0;
      return undefined;
    },
  };
  const ctx = {
    sdk: {
      SkillError: FakeSkillError,
      AbortError: FakeAbortError,
      abortable: (promise) => promise,
      sleep: () => Promise.resolve(),
    },
    signal: new AbortController().signal,
    timeoutMs: 60000,
    log: () => {},
    progress: () => {},
  };

  const result = await readSources(page, ctx, {
    sources: [parseSource(sourceA), parseSource(sourceB)],
    maxSources: 2,
    maxPosts: 1,
    scanLimit: 200,
    deadline: Date.now() + 60000,
    accountRef: 'facebook-main',
  });
  const bySource = new Map(result.sources.map((item) => [item.source, item]));
  assert.ok(bySource.has(sourceB), 'later source must be read');
  assert.equal(bySource.get(sourceB).count, 1);
  assert.ok(bySource.get(sourceA).count <= 100, 'first source must not eat the whole budget');
});

test('normalizeState: preserves today and prunes old days', () => {
  const state = normalizeState({
    days: {
      [dayKey(NOW)]: { likes: 3 },
      '2000-01-01': { likes: 99 },
    },
  }, NOW);
  assert.equal(state.days[dayKey(NOW)].likes, 3);
  assert.equal(state.days['2000-01-01'], undefined);
});
