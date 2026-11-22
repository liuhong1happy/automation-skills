// Independent audit tests for facebook.grow: manifest contract, static safety,
// ledger-status compatibility, duplicate-candidate handling and quota accumulation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  buildGrowResult,
  normalizeParams,
  parseProfileLink,
  planGrow,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'facebook.grow';
const EXPECTED_SIDE_EFFECTS = true;
const ALLOWED_LEDGER_STATUS = ['observed', 'planned', 'done', 'failed', 'skipped'];
const DAY_MS = 24 * 60 * 60 * 1000;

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
  const clicks = [];
  const logs = [];
  let currentUrl = 'about:blank';
  const relations = new Map();
  const stateFor = (url) => {
    if (!relations.has(url)) {
      relations.set(url, {
        following: Boolean(opts.initialRelationship?.following),
        friend: Boolean(opts.initialRelationship?.friend),
        requestPending: Boolean(opts.initialRelationship?.requestPending),
        hasFollowButton: true,
        hasAddFriendButton: true,
      });
    }
    return relations.get(url);
  };
  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2F' : url;
    },
    url() { return currentUrl; },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : String(fn);
      calls.push({ kind: 'evaluate', name, arg });
      if (name === 'readGrowPageState') {
        return opts.pageState
          ? opts.pageState({ url: currentUrl, clicks, calls })
          : { ...DEFAULT_PAGE_STATE };
      }
      if (name === 'readRelationshipState') return { ...stateFor(currentUrl) };
      if (name === 'clickProfileAction') {
        clicks.push({ action: arg?.action, url: currentUrl });
        if (opts.noClick) return { found: false, clicked: false };
        if (opts.disabled) return { found: true, clicked: false, disabled: true };
        const state = stateFor(currentUrl);
        if (!opts.noToggle) {
          if (arg?.action === 'follow') state.following = true;
          else state.requestPending = true;
        }
        return { found: true, clicked: true };
      }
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
  return { ctx, calls, clicks, logs };
}

function candidate(uid, url, overrides = {}) {
  return {
    uid,
    profileUrl: url,
    leadType: 'dealer',
    confidence: 0.9,
    source: 'following',
    ...overrides,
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

test('canonical result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  assert.deepEqual(Object.keys(buildGrowResult()).sort(), expected);
});

/* ------------------------------------------------------------------ */
/* BUG: ledger status compatibility                                     */
/* ------------------------------------------------------------------ */

test('BUG: real-run ledger actions use non-server statuses (performed/unknown)', async () => {
  const { ctx } = makeHarness();
  const result = await execute({
    params: {
      dryRun: false,
      candidates: [candidate('alpha', '/alpha')],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: false },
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
/* dedup / planning gaps                                                */
/* ------------------------------------------------------------------ */

test('BUG: same profile with different uids is planned twice', () => {
  const normalized = normalizeParams({
    candidates: [
      candidate('uid-a', '/same'),
      candidate('uid-b', '/same'),
    ],
    criteria: { types: ['dealer'] },
    actions: { follow: true, addFriend: false },
  });
  const { planned, skipped } = planGrow({
    candidates: normalized.candidates,
    criteria: normalized.criteria,
    actions: { follow: true, addFriend: false },
  });
  // planGrow's contract says duplicates by uid / profileUrl are skipped.
  assert.equal(planned.length, 1);
  assert.ok(skipped.some((item) => item.reason === 'duplicate_candidate'));
});

test('buyer_intent is follow-only even when follow is disabled', () => {
  const normalized = normalizeParams({
    candidates: [candidate('buyer', '/buyer', { leadType: 'buyer_intent', confidence: 0.8 })],
    criteria: { types: ['buyer_intent'] },
    actions: { follow: false, addFriend: true },
  });
  const { planned, skipped } = planGrow({
    candidates: normalized.candidates,
    criteria: normalized.criteria,
    actions: { follow: false, addFriend: true },
  });
  assert.equal(planned.length, 0);
  assert.equal(skipped[0].reason, 'buyer_intent_follow_only');
});

test('ledger dedup respects the lookback window and status', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  const normalized = normalizeParams({
    candidates: [candidate('alpha', '/alpha')],
    criteria: { types: ['dealer'] },
    actions: { follow: true, addFriend: false },
  });
  const base = {
    candidates: normalized.candidates,
    criteria: normalized.criteria,
    actions: { follow: true, addFriend: false },
    now,
    lookbackDays: 30,
  };

  const oldAt = new Date(now.getTime() - 100 * DAY_MS).toISOString();
  const old = planGrow({
    ...base,
    ledger: [{ action: 'follow', status: 'performed', target: 'alpha', url: 'https://www.facebook.com/alpha', at: oldAt }],
  });
  assert.equal(old.planned.length, 1, 'old ledger entries must not block');

  const recentAt = new Date(now.getTime() - 2 * DAY_MS).toISOString();
  const recent = planGrow({
    ...base,
    ledger: [{ action: 'follow', status: 'performed', target: 'alpha', url: 'https://www.facebook.com/alpha', at: recentAt }],
  });
  assert.equal(recent.planned.length, 0);
  assert.equal(recent.skipped[0].reason, 'recent_ledger_action');

  const unknown = planGrow({
    ...base,
    ledger: [{ action: 'follow', status: 'unknown', target: 'alpha', url: 'https://www.facebook.com/alpha', at: recentAt }],
  });
  assert.equal(unknown.planned.length, 0, 'unknown side effects must block a retry');

  const plannedOnly = planGrow({
    ...base,
    ledger: [{ action: 'follow', status: 'planned', target: 'alpha', url: 'https://www.facebook.com/alpha', at: recentAt }],
  });
  assert.equal(plannedOnly.planned.length, 1, 'planned ledger entries do not block');
});

test('parseProfileLink whitelist/canonicalisation edge cases', () => {
  assert.deepEqual(parseProfileLink('https://www.facebook.com/l.php?u=https%3A%2F%2Fwww.facebook.com%2Fabc'), {
    profileUrl: 'https://www.facebook.com/abc',
    userId: 'abc',
  });
  assert.equal(parseProfileLink('https://www.facebook.com/profile.php?id=10001&sk=about'), null);
  assert.equal(parseProfileLink('https://www.facebook.com/groups/1'), null);
  assert.equal(parseProfileLink('javascript:alert(1)'), null);
  assert.equal(parseProfileLink('https://evil.com/abc'), null);
});

test('normalizeParams rejects unsafe/underspecified jobs', () => {
  const base = {
    candidates: [candidate('alpha', '/alpha')],
    criteria: { types: ['dealer'] },
  };
  const cases = [
    { ...base, candidates: [] },
    { ...base, candidates: 'x' },
    { ...base, candidates: new Array(501).fill(candidate('alpha', '/alpha')) },
    { candidates: base.candidates },
    { ...base, criteria: {} },
    { ...base, criteria: { types: [] } },
    { ...base, criteria: { types: ['nope'] } },
    { ...base, actions: { follow: false, addFriend: false } },
    { ...base, lookbackDays: 0 },
    { ...base, lookbackDays: 181 },
    { ...base, dryRun: 'false' },
    { ...base, accountRef: '!!!' },
    { ...base, quotaUsed: { followDaily: -1 } },
  ];
  for (const params of cases) {
    assert.throws(() => normalizeParams(params), (error) => error.code === 'invalid_params', JSON.stringify(params).slice(0, 120));
  }
});

/* ------------------------------------------------------------------ */
/* executor gaps                                                        */
/* ------------------------------------------------------------------ */

test('selector_not_found and action_disabled are per-target skips', async () => {
  for (const [opts, reason] of [[{ noClick: true }, 'selector_not_found'], [{ disabled: true }, 'action_disabled']]) {
    const { ctx, clicks } = makeHarness(opts);
    const result = await execute({
      params: {
        dryRun: false,
        candidates: [candidate('alpha', '/alpha')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
      },
      ctx,
    });
    assert.equal(clicks.length, 1);
    assert.equal(result.counts.performed, 0);
    assert.ok(result.skipped.some((item) => item.reason === reason));
  }
});

test('risk notice after a click throws need_human and stops', async () => {
  const { ctx, clicks } = makeHarness({
    pageState: ({ clicks: done }) => (done.length > 0
      ? { ...DEFAULT_PAGE_STATE, alertText: "You're temporarily blocked from sending friend requests." }
      : { ...DEFAULT_PAGE_STATE }),
  });
  await assert.rejects(
    execute({
      params: {
        dryRun: false,
        candidates: [candidate('alpha', '/alpha')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
      },
      ctx,
    }),
    (error) => error instanceof SkillError && error.code === 'need_human',
  );
  assert.equal(clicks.length, 1, 'must stop after the first click');
});

test('quota used accumulates across runs through quotaUsed', async () => {
  const candidates = [candidate('alpha', '/alpha'), candidate('bravo', '/bravo')];
  const params = {
    candidates,
    criteria: { types: ['dealer'] },
    actions: { follow: true, addFriend: false },
    dailyQuota: { follow: 1, addFriend: 1 },
    hourlyQuota: { follow: 10, addFriend: 10 },
    dryRun: true,
  };
  const first = await execute({ params, ctx: makeHarness().ctx });
  assert.equal(first.planned.length, 1);
  assert.equal(first.quota.follow.dailyUsed, 1);
  assert.ok(first.skipped.some((item) => item.reason === 'quota_exceeded'));

  const second = await execute({
    params: {
      ...params,
      quotaUsed: {
        followDaily: first.quota.follow.dailyUsed,
        followHourly: first.quota.follow.hourlyUsed,
      },
    },
    ctx: makeHarness().ctx,
  });
  assert.equal(second.planned.length, 0);
  assert.ok(second.skipped.every((item) => item.reason === 'quota_exceeded'));
});
