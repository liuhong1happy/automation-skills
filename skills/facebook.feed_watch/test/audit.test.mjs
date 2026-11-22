// Independent audit tests for facebook.feed_watch: manifest contract, static safety,
// statePath persistence, cross-run like quota, time parsing and input limits.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  LIKE_DAILY_QUOTA,
  aggregatePeople,
  buildFeedResult,
  buildLikePlan,
  dayKey,
  emptyState,
  normalizeFeedPost,
  normalizeParams,
  parseFacebookTime,
  selectFeedPosts,
} from '../src/params.mjs';
import { runFeedWatch } from '../src/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'facebook.feed_watch';
const EXPECTED_SIDE_EFFECTS = true;
const NOW = new Date('2026-11-22T12:00:00.000Z');
const ALLOWED_LEDGER_STATUS = ['observed', 'planned', 'done', 'failed', 'skipped'];

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}
class AbortError extends Error {
  constructor() { super('aborted'); this.name = 'AbortError'; }
}

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}
function packageFiles(all) {
  return all.filter((rel) => rel === 'icon.svg' || rel.startsWith('src/')).sort();
}
async function loadManifest() {
  return JSON.parse(await readFile(path.join(SKILL_DIR, 'manifest.json'), 'utf8'));
}

function makeCtx(overrides = {}) {
  return {
    sdk: {
      SkillError,
      AbortError,
      abortable: (promise) => promise,
      sleep: () => Promise.resolve(),
      ...overrides.sdk,
    },
    signal: new AbortController().signal,
    timeoutMs: 600000,
    log: () => {},
    progress: () => {},
  };
}

function options(overrides = {}) {
  const normalized = normalizeParams({
    sources: ['https://www.facebook.com/lagosdealer'],
    keywords: ['Toyota'],
    ...overrides,
  });
  normalized.state = overrides.stateSeed ? normalized.state : normalized.state;
  return normalized;
}

function sourceEnvelope(postUrl, authorUrl) {
  return {
    sources: [{
      source: 'https://www.facebook.com/lagosdealer',
      status: 'ok',
      count: 1,
      posts: [{
        url: postUrl,
        authorUrl,
        author: 'Dealer',
        text: 'Toyota Camry for sale',
        postedAt: '2026-11-22T07:00:00.000Z',
      }],
    }],
  };
}

/* ------------------------------------------------------------------ */
/* manifest contract                                                    */
/* ------------------------------------------------------------------ */

test('manifest: identity, category, executor, sideEffects, entry, files', async () => {
  const manifest = await loadManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, SKILL_ID);
  assert.equal(path.basename(SKILL_DIR), manifest.id);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.name && manifest.name.length > 0);
  assert.ok(manifest.summary && [...manifest.summary].length <= 140);
  assert.equal(manifest.category, 'collect');
  assert.equal(manifest.executor, 'sidecar');
  assert.equal(manifest.entry, 'src/skill.mjs');
  assert.equal(manifest.sideEffects, EXPECTED_SIDE_EFFECTS);
  assert.equal(manifest.accountRef, 'facebook-main');
  assert.ok(manifest.requires.runtimes.includes('node'));
  assert.ok(manifest.requires.tools.includes('chrome'));
  assert.ok(manifest.timeout.defaultMs <= manifest.timeout.maxMs);
  assert.equal(manifest.install.source, 'market');
  assert.ok(manifest.icon.endsWith('.svg'));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));
  assert.deepEqual(manifest.files, packageFiles(await walk(SKILL_DIR)));

  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(manifest.outputs.length > 0);
});

test('manifest: entry module exports id/version/execute matching manifest', async () => {
  const manifest = await loadManifest();
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no dynamic code/cookies/credentials/DM writes', async () => {
  for (const rel of await walk(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, `${rel}`);
    assert.doesNotMatch(source, /document\.cookie/i, `${rel}`);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, `${rel}`);
    assert.doesNotMatch(source, /addFriend|sendMessage|\/messages\//i, `${rel}`);
    for (const match of source.matchAll(/https?:\/\/([^/'"`$\s]+)/g)) {
      assert.match(match[1], /(?:^|\.)facebook\.com$/i, `${rel} has non-Facebook host ${match[1]}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* output shape / ledger                                                */
/* ------------------------------------------------------------------ */

test('canonical result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  assert.deepEqual(Object.keys(buildFeedResult()).sort(), expected);
});

test('ledger actions always use server-compatible statuses', () => {
  const result = buildFeedResult({
    actions: [
      { action: 'read', scope: 'source', status: 'observed', target: 'x' },
      { action: 'like', scope: 'post', status: 'liked', target: 'p' },
      { action: 'like', scope: 'post', status: 'post_unknown', target: 'p' },
      { action: 'like', scope: 'post', status: 'skipped', target: 'p' },
    ],
  });
  for (const action of result.actions) {
    assert.ok(ALLOWED_LEDGER_STATUS.includes(action.status), action.status);
    assert.deepEqual(Object.keys(action).sort(), ['action', 'at', 'scope', 'status', 'target', 'url']);
  }
});

/* ------------------------------------------------------------------ */
/* statePath persistence                                                */
/* ------------------------------------------------------------------ */

test('statePath is rejected; trusted state under artifactDir persists on failure', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fb-feed-state-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const stateFile = path.join(dir, 'artifacts', 'state', 'facebook.feed_watch.facebook-main.state.json');
  try {
    const ctx = makeCtx({
      sdk: {
        ensureProfileDir: () => path.join(dir, 'profile'),
        launchChrome: async () => { throw new Error('no chrome here'); },
      },
    });

    assert.throws(
      () => normalizeParams({
        sources: ['https://www.facebook.com/lagosdealer'],
        keywords: ['car'],
        statePath: path.join(dir, 'nested', 'feed.json'),
      }),
      (error) => error instanceof Error && error.code === 'invalid_params',
    );

    await assert.rejects(
      execute({
        params: { sources: ['https://www.facebook.com/lagosdealer'], keywords: ['car'], artifactDir },
        ctx,
      }),
      (error) => error instanceof SkillError && error.code === 'browser_launch_failed',
    );
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(saved.days[dayKey()].likes, 0);

    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      days: { [dayKey()]: { likes: 5, reads: 1 } },
      hours: {},
      liked: {},
      likedAuthors: {},
    }));
    await assert.rejects(
      execute({
        params: { sources: ['https://www.facebook.com/lagosdealer'], keywords: ['car'], artifactDir },
        ctx,
      }),
      (error) => error.code === 'browser_launch_failed',
    );
    const reloaded = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(reloaded.days[dayKey()].likes, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* cross-run like quota                                                 */
/* ------------------------------------------------------------------ */

test('like quota accumulates across runs via the returned state', async () => {
  const ctx = makeCtx();
  const state = emptyState(NOW);
  state.days[dayKey(NOW)].likes = LIKE_DAILY_QUOTA - 1;

  const firstAdapter = {
    async readSources() { return sourceEnvelope('https://www.facebook.com/a/posts/1', 'https://www.facebook.com/a'); },
    async likePost() { return { status: 'liked' }; },
    async sleep() {},
  };
  const firstOptions = options({ like: true, dryRun: false });
  firstOptions.state = state;
  const first = await runFeedWatch({
    options: firstOptions,
    ctx,
    adapter: firstAdapter,
    now: NOW.getTime(),
    random: () => 0.5,
  });
  assert.equal(first.status, 'ok');
  assert.equal(first.state.days[dayKey(NOW)].likes, LIKE_DAILY_QUOTA);

  const secondAdapter = {
    async readSources() { return sourceEnvelope('https://www.facebook.com/b/posts/2', 'https://www.facebook.com/b'); },
    async likePost() { throw new Error('must not like'); },
    async sleep() {},
  };
  const secondOptions = options({ like: true, dryRun: false });
  secondOptions.state = first.state;
  const second = await runFeedWatch({
    options: secondOptions,
    ctx,
    adapter: secondAdapter,
    now: NOW.getTime(),
    random: () => 0.5,
  });
  assert.equal(second.status, 'partial');
  assert.equal(second.errorCode, 'quota_exceeded');
});

/* ------------------------------------------------------------------ */
/* time / selection / plan gaps                                        */
/* ------------------------------------------------------------------ */

test('parseFacebookTime handles month-day, weekday and Chinese absolute dates', () => {
  assert.equal(parseFacebookTime('Nov 20', NOW).toISOString(), '2026-11-20T12:00:00.000Z');
  assert.equal(parseFacebookTime('Monday', NOW).toISOString(), '2026-11-16T12:00:00.000Z');
  assert.equal(parseFacebookTime('11月20日', NOW).toISOString(), '2026-11-20T12:00:00.000Z');
  assert.equal(parseFacebookTime('nonsense', NOW), null);
});

test('selectFeedPosts skips duplicates and reports max_posts_reached', () => {
  const post = {
    url: 'https://www.facebook.com/a/posts/1',
    text: 'Toyota for sale',
    postedAt: '2026-11-22T07:00:00.000Z',
  };
  const duplicate = selectFeedPosts({ posts: [post, { ...post }], keywords: ['Toyota'], xDays: 7, now: NOW });
  assert.equal(duplicate.posts.length, 1);
  assert.ok(duplicate.skipped.some((item) => item.reason === 'duplicate'));

  const capped = selectFeedPosts({
    posts: [
      post,
      { ...post, url: 'https://www.facebook.com/a/posts/2' },
    ],
    keywords: ['Toyota'],
    xDays: 7,
    now: NOW,
    maxPosts: 1,
  });
  assert.equal(capped.posts.length, 1);
  assert.ok(capped.skipped.some((item) => item.reason === 'max_posts_reached'));
});

test('buildLikePlan reports no_permalink and run_limit', () => {
  const now = NOW;
  const plan = buildLikePlan({
    posts: [
      { url: null, authorUrl: 'https://facebook.com/a' },
      { url: 'https://facebook.com/a/posts/1', authorUrl: 'https://facebook.com/a' },
      { url: 'https://facebook.com/b/posts/2', authorUrl: 'https://facebook.com/b' },
    ],
    like: true,
    state: emptyState(now),
    quota: { dailyLimit: 80, usedToday: 0 },
    now,
    maxLikesPerRun: 1,
  });
  assert.equal(plan.entries[0].reason, 'no_permalink');
  assert.ok(plan.entries.some((entry) => entry.reason === 'run_limit'));
});

test('aggregatePeople groups posts by author with matched keywords', () => {
  const people = aggregatePeople([
    { author: 'A', authorUrl: 'https://facebook.com/a', url: 'https://facebook.com/a/posts/1', matchedKeywords: ['Toyota'] },
    { author: 'A', authorUrl: 'https://facebook.com/a', url: 'https://facebook.com/a/posts/2', matchedKeywords: ['Honda', 'Toyota'] },
  ]);
  assert.equal(people.length, 1);
  assert.equal(people[0].postCount, 2);
  assert.deepEqual(people[0].posts, ['https://facebook.com/a/posts/1', 'https://facebook.com/a/posts/2']);
  assert.deepEqual(people[0].matchedKeywords, ['Toyota', 'Honda']);
});

test('normalizeFeedPost rejects foreign/credential URLs and caps text', () => {
  assert.equal(normalizeFeedPost({ url: 'https://evil.com/a/posts/1' }).url, null);
  assert.equal(normalizeFeedPost({ url: 'https://u:p@facebook.com/a/posts/1' }).url, null);
  const capped = normalizeFeedPost({ text: 'x'.repeat(25000) });
  assert.equal(capped.text.length, 20000);
});

test('normalizeParams enforces source/keyword/interval bounds', () => {
  const sources = (n) => Array.from({ length: n }, (_, i) => `https://www.facebook.com/page${i}`);
  assert.throws(() => options({ sources: sources(51) }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ sources: ['https://www.facebook.com:8443/x'] }), (error) => error.code === 'url_not_allowed');
  assert.throws(() => options({ sources: ['https://u:p@www.facebook.com/x'] }), (error) => error.code === 'url_not_allowed');
  assert.throws(() => options({ keywords: ['x'.repeat(65)] }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ keywords: Array.from({ length: 51 }, (_, i) => `k${i}`) }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ xDays: 0 }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ xDays: 31 }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ maxPosts: 0 }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ intervalMinMs: 1000, intervalMaxMs: 400000 }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ actions: { follow: true } }), (error) => error.code === 'invalid_params');
});

test('readSources throwing is a page_load_timeout failure, not empty', async () => {
  const ctx = makeCtx();
  const adapter = {
    async readSources() { throw new Error('browser exploded'); },
    async likePost() { throw new Error('unexpected'); },
    async sleep() {},
  };
  await assert.rejects(
    runFeedWatch({
      options: options(),
      ctx,
      adapter,
      now: NOW.getTime(),
      random: () => 0.5,
    }),
    (error) => error instanceof SkillError && error.code === 'page_load_timeout',
  );
});
