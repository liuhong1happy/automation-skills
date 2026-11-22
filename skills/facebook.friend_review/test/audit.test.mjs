// Independent audit tests for facebook.friend_review: manifest contract, static safety,
// bot_added-only removal, ledger-status compatibility and cross-run quota.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  botAddedIndex,
  buildReviewResult,
  normalizeFriend,
  normalizeParams,
  normalizeRequest,
  planFriendCleanup,
  planRequestAccepts,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'facebook.friend_review';
const EXPECTED_SIDE_EFFECTS = true;
const ALLOWED_LEDGER_STATUS = ['observed', 'planned', 'done', 'failed', 'skipped'];
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'friend-review.json');

const DEFAULT_PAGE_STATE = Object.freeze({
  checkpoint: false,
  loginForm: false,
  hasFeed: true,
  alertText: '',
  bodyText: '',
});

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

function makeHarness(opts = {}) {
  const calls = [];
  const requestClicks = [];
  const unfriendSteps = [];
  const logs = [];
  let currentUrl = 'about:blank';
  const fixture = opts.fixture;
  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2F' : url;
    },
    url() { return currentUrl; },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : String(fn);
      calls.push({ kind: 'evaluate', name, arg });
      if (name === 'readReviewPageState') {
        return opts.pageState
          ? opts.pageState({ url: currentUrl, requestClicks, unfriendSteps })
          : { ...DEFAULT_PAGE_STATE };
      }
      if (name === 'extractFriendRequests') return opts.requests ?? fixture.requests;
      if (name === 'extractManagedFriends') return opts.friends ?? fixture.friends;
      if (name === 'clickRequestAction') {
        requestClicks.push({ ...arg, url: currentUrl });
        return opts.clickRequest ? opts.clickRequest(arg, currentUrl) : { found: true, clicked: true };
      }
      if (name === 'verifyRequestHandled') {
        return opts.verifyRequest ? opts.verifyRequest(arg, currentUrl) : true;
      }
      if (name === 'openFriendMenu' || name === 'clickUnfriendMenuItem' || name === 'confirmUnfriendDialog') {
        unfriendSteps.push({ step: name, url: currentUrl });
        return opts.unfriendStep ? opts.unfriendStep(name, currentUrl) : { found: true, clicked: true };
      }
      if (name === 'verifyUnfriended') return opts.verifyUnfriend ? opts.verifyUnfriend(currentUrl) : true;
      return undefined;
    },
  };
  const handle = { page, async close() { calls.push({ kind: 'close' }); } };
  const sdk = {
    SkillError,
    AbortError,
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    ensureProfileDir: () => '/tmp/fake-facebook-profile',
    launchChrome: () => { calls.push({ kind: 'launch' }); return Promise.resolve(handle); },
  };
  const ctx = {
    sdk,
    signal: new AbortController().signal,
    timeoutMs: 600000,
    log: (level, message) => logs.push({ level, message }),
    progress: () => {},
  };
  return { ctx, calls, requestClicks, unfriendSteps, logs };
}

async function fixtureData() {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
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
  assert.equal(manifest.category, 'publish');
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
  const dryRun = manifest.params.find((param) => param.name === 'dryRun');
  assert.equal(dryRun.default, true);
  assert.ok(manifest.outputs.length > 0);
});

test('manifest: entry module exports id/version/execute matching manifest', async () => {
  const manifest = await loadManifest();
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no dynamic code/cookies/credentials and facebook-only literals', async () => {
  for (const rel of await walk(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, `${rel}`);
    assert.doesNotMatch(source, /document\.cookie/i, `${rel}`);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, `${rel}`);
    for (const match of source.matchAll(/https?:\/\/([^/'"`$\s]+)/g)) {
      assert.match(match[1], /(?:^|\.)facebook\.com$/i, `${rel} has non-Facebook host ${match[1]}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* output shape                                                         */
/* ------------------------------------------------------------------ */

test('canonical result shape matches manifest top-level outputs (needHuman conditional)', async () => {
  const manifest = await loadManifest();
  const topLevel = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))];
  const actual = Object.keys(buildReviewResult()).sort();
  for (const key of actual) assert.ok(topLevel.includes(key), `unexpected ${key}`);
  assert.deepEqual(actual, topLevel.filter((name) => name !== 'needHuman').sort());
});

/* ------------------------------------------------------------------ */
/* BUG: ledger status compatibility                                     */
/* ------------------------------------------------------------------ */

test('BUG: real-run ledger actions use non-server statuses (performed/blocked/unknown)', async () => {
  const fixture = await fixtureData();
  const { ctx } = makeHarness({ fixture });
  const result = await execute({
    params: {
      dryRun: false,
      confirmRemove: false,
      accept: { enabled: true },
      unfriend: { enabled: true, scope: 'bot_added' },
      ledger: fixture.ledger,
    },
    ctx,
  });
  assert.ok(result.actions.length > 0);
  for (const action of result.actions) {
    assert.ok(
      ALLOWED_LEDGER_STATUS.includes(action.status),
      `server social_action rejects status ${JSON.stringify(action.status)}`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* BUG: duplicate profile with different uid                            */
/* ------------------------------------------------------------------ */

test('BUG: duplicate requests with the same profileUrl but different uid are both planned', async () => {
  const now = new Date();
  const base = {
    profileUrl: '/same',
    name: 'Same Person',
    headline: 'Car dealer in Lagos',
    posts: [{ url: 'https://www.facebook.com/same/posts/1', text: 'Toyota for sale', postedAt: now.toISOString() }],
  };
  const accept = normalizeParams({ accept: { types: ['dealer'], minConfidence: 0.6 } }).accept;
  const requests = [
    normalizeRequest({ ...base, uid: 'uid-a' }, 0, now),
    normalizeRequest({ ...base, uid: 'uid-b' }, 1, now),
  ];
  const { planned, skipped } = planRequestAccepts({ requests, accept, now });
  assert.equal(planned.length, 1);
  assert.ok(skipped.some((item) => item.reason === 'duplicate_request'));
});

test('BUG: duplicate friends with the same profileUrl but different uid are both removable', async () => {
  const now = new Date();
  const unfriend = normalizeParams({ unfriend: { enabled: true, types: ['dealer'] } }).unfriend;
  const botAdded = botAddedIndex([{
    action: 'add_friend',
    scope: 'bot_added',
    status: 'performed',
    target: 'uid-a',
    url: 'https://www.facebook.com/same',
    at: new Date(now.getTime() - 60 * 24 * 3600 * 1000).toISOString(),
  }]);
  const base = {
    profileUrl: '/same',
    headline: 'Looking for a car, budget N5m',
    friendSinceDays: 60,
    interacted: false,
  };
  const friends = [
    normalizeFriend({ ...base, uid: 'uid-a' }, 0, now),
    normalizeFriend({ ...base, uid: 'uid-b' }, 1, now),
  ];
  const { removalList, skipped } = planFriendCleanup({ friends, botAdded, unfriend, now });
  assert.equal(removalList.length, 1);
  assert.ok(skipped.some((item) => item.reason === 'duplicate_friend'));
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('accept disabled yields accept_disabled skips', async () => {
  const fixture = await fixtureData();
  const now = new Date();
  const accept = normalizeParams({ accept: { enabled: false } }).accept;
  const requests = fixture.requests.map((raw, index) => normalizeRequest(raw, index, now));
  const { planned, skipped } = planRequestAccepts({ requests, accept, now });
  assert.equal(planned.length, 0);
  assert.ok(skipped.every((item) => item.reason === 'accept_disabled'));
});

test('unfriend honours keepIfInteracted=false and the minAgeDays boundary', async () => {
  const now = new Date();
  const botAdded = botAddedIndex([{
    action: 'add_friend', scope: 'bot_added', status: 'performed',
    target: 'xx', url: 'https://www.facebook.com/xx',
  }]);
  const unfriend = normalizeParams({ unfriend: { enabled: true, types: ['dealer'], keepIfInteracted: false } }).unfriend;
  const friend = normalizeFriend({
    uid: 'xx',
    profileUrl: '/xx',
    headline: 'Looking for a car',
    friendSinceDays: 30,
    interacted: true,
  }, 0, now);
  const { removalList, skipped } = planFriendCleanup({ friends: [friend], botAdded, unfriend, now });
  assert.equal(removalList.length, 1);
  assert.equal(skipped.some((item) => item.reason === 'interacted'), false);

  const tooNew = normalizeFriend({
    uid: 'xx', profileUrl: '/xx', headline: 'Looking for a car', friendSinceDays: 29, interacted: false,
  }, 0, now);
  const result = planFriendCleanup({ friends: [tooNew], botAdded, unfriend, now });
  assert.equal(result.removalList.length, 0);
  assert.ok(result.skipped.some((item) => item.reason === 'too_new'));
});

test('normalizeParams validates bounds and booleans', () => {
  const cases = [
    { maxRequests: 0 }, { maxRequests: 201 },
    { maxFriends: 0 }, { maxFriends: 501 },
    { confirmRemove: 'yes' }, { dryRun: 'false' },
    { accountRef: '!!!' },
    { accept: { minConfidence: 1.5 } },
    { accept: { types: [] } },
    { accept: { types: ['nope'] } },
    { accept: { keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) } },
    { unfriend: { scope: 'all' } },
    { unfriend: { scope: 'friends' } },
    { unfriend: { minAgeDays: 0 } },
    { unfriend: { minAgeDays: 366 } },
    { quotaUsed: { reviewHourly: -1 } },
  ];
  for (const params of cases) {
    assert.throws(() => normalizeParams(params), (error) => error.code === 'invalid_params', JSON.stringify(params));
  }
});

test('unconfirmed accept is recorded as unknown without retrying', async () => {
  const fixture = await fixtureData();
  const { ctx, requestClicks } = makeHarness({ fixture, verifyRequest: () => false });
  const result = await execute({
    params: { dryRun: false, accept: { enabled: true }, unfriend: { enabled: false }, ledger: fixture.ledger },
    ctx,
  });
  assert.equal(requestClicks.length, 2);
  assert.equal(result.counts.requestsUnknown, 2);
  assert.equal(result.counts.requestsAccepted, 0);
  assert.ok(result.performed.every((item) => item.status === 'unknown'));
});

test('quota accumulates across runs via quotaUsed', async () => {
  const fixture = await fixtureData();
  const firstHarness = makeHarness({ fixture });
  const first = await execute({
    params: { dryRun: false, accept: { enabled: true }, unfriend: { enabled: false }, ledger: fixture.ledger },
    ctx: firstHarness.ctx,
  });
  assert.equal(first.counts.requestsAccepted, 2);
  assert.equal(first.quota.dailyUsed, 2);

  const secondHarness = makeHarness({ fixture });
  const second = await execute({
    params: {
      dryRun: false,
      accept: { enabled: true },
      unfriend: { enabled: false },
      ledger: fixture.ledger,
      dailyQuota: 2,
      hourlyQuota: 20,
      quotaUsed: { reviewDaily: first.quota.dailyUsed, reviewHourly: first.quota.hourlyUsed },
    },
    ctx: secondHarness.ctx,
  });
  assert.equal(second.counts.requestsAccepted, 0);
  assert.equal(secondHarness.requestClicks.length, 0);
  assert.ok(second.skipped.some((item) => item.reason === 'quota_exceeded'));
});

test('risk notice after an accept click stops before touching the removal list', async () => {
  const fixture = await fixtureData();
  const { ctx, unfriendSteps } = makeHarness({
    fixture,
    pageState: ({ requestClicks }) => (requestClicks.length > 0
      ? { ...DEFAULT_PAGE_STATE, alertText: "You're temporarily blocked from accepting friend requests." }
      : { ...DEFAULT_PAGE_STATE }),
  });
  await assert.rejects(
    execute({
      params: {
        dryRun: false,
        confirmRemove: true,
        accept: { enabled: true },
        unfriend: { enabled: true, scope: 'bot_added' },
        ledger: fixture.ledger,
      },
      ctx,
    }),
    (error) => error instanceof SkillError && error.code === 'need_human',
  );
  assert.equal(unfriendSteps.length, 0);
});
