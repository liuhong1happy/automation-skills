// Fixture + mock-SDK coverage for facebook.grow.
//
// 覆盖服务端依赖的行为：
//   - 必须提供 criteria，候选人必须带 leadType/confidence
//   - 条件过滤、uid/主页去重、ledger 近 30 天去重
//   - 配额（follow 40/天 10/小时，addFriend 20/天 5/小时）与超限跳过
//   - dryRun 只做计划：不启动浏览器、不点任何按钮
//   - 风控/检查点 -> need_human
//   - 每个尝试目标都有 {target,status,errorCode} 回执
//   - 日志不包含 cookie / password 等敏感值

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ADDFRIEND_DAILY_MAX,
  FOLLOW_DAILY_MAX,
  InputError,
  buildQuota,
  consumeQuota,
  ledgerEntry,
  matchRiskControlNotice,
  nextDelayMs,
  normalizeParams,
  parseProfileLink,
  planGrow,
  quotaAvailable,
} from '../src/params.mjs';
import { execute } from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'grow-candidates.json');
const manifest = JSON.parse(await readFile(path.join(HERE, '..', 'manifest.json'), 'utf8'));
const fixture = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));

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

const DEFAULT_PAGE_STATE = Object.freeze({
  checkpoint: false,
  loginForm: false,
  hasFeed: true,
  alertText: '',
  bodyText: '',
});

function makeHarness(opts = {}) {
  const calls = [];
  const clicks = [];
  const profileStates = new Map();
  let currentUrl = 'about:blank';

  const stateFor = (url) => {
    if (!profileStates.has(url)) {
      profileStates.set(url, {
        following: Boolean(opts.initialRelationship?.following),
        friend: Boolean(opts.initialRelationship?.friend),
        requestPending: Boolean(opts.initialRelationship?.requestPending),
        hasFollowButton: true,
        hasAddFriendButton: true,
      });
    }
    return profileStates.get(url);
  };

  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2F' : url;
    },
    url() {
      return currentUrl;
    },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : String(fn);
      calls.push({ kind: 'evaluate', name, arg });
      if (name === 'readGrowPageState') {
        if (opts.pageStateThrowAfterClick && clicks.length > 0) {
          throw new Error('page read exploded after click');
        }
        return opts.pageState ? opts.pageState(currentUrl) : { ...DEFAULT_PAGE_STATE };
      }
      if (name === 'readRelationshipState') {
        return {
          ...stateFor(currentUrl),
          targetVerified: opts.targetUnverified ? false : true,
        };
      }
      if (name === 'clickProfileAction') {
        clicks.push({ action: arg?.action, url: currentUrl });
        if (opts.throwOnClick) throw new Error('click evaluate exploded');
        if (opts.noClick) return { found: false, clicked: false };
        if (opts.disabled) return { found: true, clicked: false, disabled: true };
        const state = stateFor(currentUrl);
        if (arg?.action === 'follow' && !opts.noToggle) state.following = true;
        if (arg?.action === 'add_friend' && !opts.noToggle) state.requestPending = true;
        return { found: true, clicked: true };
      }
      return undefined;
    },
  };

  const handle = {
    page,
    async close() {
      calls.push({ kind: 'close' });
    },
  };

  const logs = [];
  const sdk = {
    SkillError: FakeSkillError,
    AbortError: FakeAbortError,
    abortable: (promise) => promise,
    sleep: () => Promise.resolve(),
    ensureProfileDir: () => '/tmp/fake-facebook-profile',
    launchChrome: () => {
      calls.push({ kind: 'launch' });
      return Promise.resolve(handle);
    },
    ...opts.sdk,
  };

  const ctx = {
    sdk,
    signal: new AbortController().signal,
    timeoutMs: 600000,
    log: (level, message) => logs.push({ level, message }),
    progress: () => {},
  };

  return { ctx, calls, clicks, logs, page };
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

function expectInputError(fn, code = 'invalid_params') {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

function expectSkillError(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof FakeSkillError, `expected SkillError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('identity and manifest contract', () => {
  assert.equal(manifest.id, 'facebook.grow');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(manifest.sideEffects, true);
  assert.equal(manifest.accountRef, 'facebook-main');
  assert.equal(manifest.executor, 'sidecar');
  const dryRun = manifest.params.find((param) => param.name === 'dryRun');
  assert.equal(dryRun.default, true);
  assert.deepEqual(
    manifest.files,
    ['icon.svg', 'src/params.mjs', 'src/skill.mjs', 'src/state.mjs'],
  );
});

test('parseProfileLink: whitelist and canonicalisation', () => {
  assert.deepEqual(parseProfileLink('https://www.facebook.com/john.doe'), {
    profileUrl: 'https://www.facebook.com/john.doe',
    userId: 'john.doe',
  });
  assert.deepEqual(parseProfileLink('https://www.facebook.com/people/John-Doe/100012345/'), {
    profileUrl: 'https://www.facebook.com/profile.php?id=100012345',
    userId: '100012345',
  });
  assert.equal(parseProfileLink('https://evil.com/john.doe'), null);
  assert.equal(parseProfileLink('https://www.facebook.com/groups/1'), null);
  assert.equal(parseProfileLink('javascript:alert(1)'), null);
});

test('normalizeParams: criteria and classified candidates are mandatory', () => {
  const base = {
    candidates: [{
      uid: 'alpha',
      profileUrl: '/alpha',
      leadType: 'dealer',
      confidence: 0.9,
      source: 'following',
    }],
    criteria: { types: ['dealer'] },
  };
  const normalized = normalizeParams(base);
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.criteria.minConfidence, 0.6);
  assert.deepEqual(normalized.actions, { follow: true, addFriend: false });
  assert.equal(normalized.candidates[0].profileUrl, 'https://www.facebook.com/alpha');
  assert.equal(normalized.candidates[0].uid, 'alpha');

  expectInputError(() => normalizeParams({ candidates: base.candidates }));
  expectInputError(() => normalizeParams({ ...base, criteria: {} }));
  expectInputError(() => normalizeParams({ ...base, candidates: [] }));
  expectInputError(() => normalizeParams({
    ...base,
    candidates: [{ profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 }],
    criteria: { types: ['nope'] },
  }));
  expectInputError(() => normalizeParams({
    ...base,
    candidates: [{ profileUrl: '/alpha', leadType: 'dealer' }],
  }));
  expectInputError(() => normalizeParams({
    ...base,
    candidates: [{ profileUrl: '/alpha', confidence: 0.9 }],
  }));
  expectInputError(() => normalizeParams({
    ...base,
    candidates: [{ profileUrl: '/alpha', leadType: 'dealer', confidence: 1.5 }],
  }));
  expectInputError(() => normalizeParams({
    ...base,
    candidates: [{ profileUrl: 'https://evil.com/alpha', leadType: 'dealer', confidence: 0.9 }],
  }), 'url_not_allowed');
});

test('normalizeParams: quota can only be lowered below the documented maxima', () => {
  const base = {
    candidates: [{
      profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9,
    }],
    criteria: { types: ['dealer'] },
    dailyQuota: { follow: 999, addFriend: 999 },
    hourlyQuota: { follow: 999, addFriend: 999 },
  };
  const normalized = normalizeParams(base);
  assert.equal(normalized.quota.follow.dailyLimit, FOLLOW_DAILY_MAX);
  assert.equal(normalized.quota.addFriend.dailyLimit, ADDFRIEND_DAILY_MAX);
  assert.equal(normalized.quota.follow.hourlyLimit, 10);
  assert.equal(normalized.quota.addFriend.hourlyLimit, 5);

  const lowered = normalizeParams({
    ...base,
    dailyQuota: { follow: 3, addFriend: 2 },
    hourlyQuota: { follow: 2, addFriend: 1 },
    quotaUsed: { followDaily: 1, followHourly: 1, addFriendDaily: 0, addFriendHourly: 0 },
  });
  assert.equal(lowered.quota.follow.dailyLimit, 3);
  assert.equal(lowered.quota.follow.dailyUsed, 1);
});

test('planGrow: criteria, state, ledger and buyer_intent rules from the fixture', () => {
  const normalized = normalizeParams({
    candidates: fixture.candidates,
    criteria: { types: ['dealer', 'importer', 'buyer_intent'], minConfidence: 0.6 },
    actions: { follow: true, addFriend: true },
    ledger: fixture.ledger,
    lookbackDays: 30,
  });
  const { planned, skipped } = planGrow({
    candidates: normalized.candidates,
    criteria: normalized.criteria,
    actions: normalized.actions,
    ledger: normalized.ledger,
    now: new Date(fixture.now),
    lookbackDays: normalized.lookbackDays,
  });

  assert.deepEqual(
    planned.map((item) => `${item.target}:${item.action}`),
    ['alpha:follow', 'alpha:add_friend', 'charlie:add_friend', 'dana:follow'],
  );
  const reasons = Object.fromEntries(
    skipped.map((item) => [`${item.target}:${item.action ?? 'any'}`, item.reason]),
  );
  assert.equal(reasons['bravo:follow'], 'already_connected');
  assert.equal(reasons['bravo:add_friend'], 'already_connected');
  assert.equal(reasons['charlie:follow'], 'recent_ledger_action');
  assert.equal(reasons['dana:add_friend'], 'buyer_intent_follow_only');
  assert.equal(reasons['echo:any'], 'criteria_not_met');
});

test('planGrow: keyword and source filters are enforced', () => {
  const normalized = normalizeParams({
    candidates: fixture.candidates,
    criteria: { types: ['dealer'], sources: ['friends'], keywords: ['autos'] },
    actions: { follow: true, addFriend: false },
  });
  const { planned, skipped } = planGrow({
    candidates: normalized.candidates,
    criteria: normalized.criteria,
    actions: normalized.actions,
    ledger: [],
    now: new Date(fixture.now),
  });
  assert.deepEqual(planned, []);
  // Only bravo is a dealer from friends, but bravo matches the keyword; it is
  // skipped because its state is request_pending.
  assert.equal(
    skipped.find((item) => item.target === 'bravo')?.reason,
    'already_connected',
  );
});

test('quota: daily and hourly caps block further actions', () => {
  const quota = buildQuota({
    dailyQuota: { follow: 2, addFriend: 1 },
    hourlyQuota: { follow: 1, addFriend: 1 },
  });
  assert.equal(quotaAvailable(quota, 'follow'), true);
  assert.equal(consumeQuota(quota, 'follow'), true);
  assert.equal(quotaAvailable(quota, 'follow'), false);
  assert.equal(consumeQuota(quota, 'follow'), false);
  assert.equal(consumeQuota(quota, 'add_friend'), true);
  assert.equal(consumeQuota(quota, 'add_friend'), false);
  assert.equal(quota.follow.dailyUsed, 1);
  assert.equal(quota.addFriend.dailyUsed, 1);
});

test('nextDelayMs: follow 15–40s, add friend 30–90s', () => {
  assert.equal(nextDelayMs('follow', () => 0), 15000);
  assert.equal(nextDelayMs('follow', () => 1), 40000);
  assert.equal(nextDelayMs('add_friend', () => 0), 30000);
  assert.equal(nextDelayMs('add_friend', () => 1), 90000);
  const mid = nextDelayMs('follow', () => 0.5);
  assert.ok(mid >= 15000 && mid <= 40000);
});

test('matchRiskControlNotice detects friend-request/follow limits', () => {
  assert.ok(matchRiskControlNotice("You're temporarily blocked from sending friend requests."));
  assert.ok(matchRiskControlNotice('We limit how often you can add friends.'));
  assert.ok(matchRiskControlNotice('You are sending friend requests too fast.'));
  assert.ok(matchRiskControlNotice('你暂时被限制加好友'));
  assert.equal(matchRiskControlNotice('Toyota Camry for sale'), null);
  assert.equal(matchRiskControlNotice(''), null);
});

test('execute dryRun: plans only, no browser and no write clicks', async () => {
  const { ctx, calls, clicks, logs } = makeHarness();
  const result = await execute({
    params: {
      candidates: fixture.candidates,
      criteria: { types: ['dealer', 'importer', 'buyer_intent'], minConfidence: 0.6 },
      actions: { follow: true, addFriend: true },
      ledger: fixture.ledger,
      dailyQuota: { follow: 1, addFriend: 10 },
      hourlyQuota: { follow: 10, addFriend: 10 },
    },
    ctx,
  });

  assert.equal(result.dryRun, true);
  assert.equal(calls.some((call) => call.kind === 'launch'), false);
  assert.equal(clicks.length, 0);
  assert.deepEqual(result.planned.map((item) => `${item.target}:${item.action}`), [
    'alpha:follow',
    'alpha:add_friend',
    'charlie:add_friend',
  ]);
  assert.equal(result.skipped.some((item) => item.reason === 'quota_exceeded'), true);
  assert.equal(result.counts.performed, 0);
  assert.equal(result.actions.every((entry) => entry.status === 'planned'), true);
  assert.equal(result.actions.some((entry) => entry.scope === 'bot_added'), true);
  assert.equal(logs.some((entry) => /cookie|password|passwd|sessionid|xs=/i.test(entry.message)), false);
});

test('execute non-dryRun: quota blocks extra targets and returns per-target receipts', async () => {
  const { ctx, calls, clicks } = makeHarness();
  const result = await execute({
    params: {
      dryRun: false,
      candidates: [
        { uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 },
        { uid: 'bravo', profileUrl: '/bravo', leadType: 'dealer', confidence: 0.85 },
      ],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: false },
      dailyQuota: { follow: 1, addFriend: 1 },
      hourlyQuota: { follow: 1, addFriend: 1 },
    },
    ctx,
  });

  assert.equal(calls.some((call) => call.kind === 'launch'), true);
  assert.equal(clicks.length, 1);
  assert.equal(result.counts.performed, 1);
  assert.equal(result.counts.skipped, 1);
  assert.equal(result.skipped[0].reason, 'quota_exceeded');
  assert.deepEqual(Object.keys(result.performed[0]).sort(), [
    'action', 'at', 'errorCode', 'status', 'target', 'url',
  ]);
  assert.equal(result.performed[0].status, 'performed');
  assert.equal(result.performed[0].errorCode, null);
  assert.deepEqual(
    result.actions.map((entry) => `${entry.action}:${entry.scope}:${entry.status}`),
    ['follow:following:done'],
  );
});

test('execute non-dryRun: risk-control stops with need_human before any click', async () => {
  const { ctx, clicks } = makeHarness({
    pageState: () => ({
      ...DEFAULT_PAGE_STATE,
      alertText: "You're temporarily blocked from sending friend requests.",
    }),
  });
  await expectSkillError(execute({
    params: {
      dryRun: false,
      candidates: [{ uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 }],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: true },
    },
    ctx,
  }), 'need_human');
  assert.equal(clicks.length, 0);
});

test('execute non-dryRun: login wall is need_human and never auto-logs-in', async () => {
  const { ctx, clicks } = makeHarness({ loginWall: true });
  await expectSkillError(execute({
    params: {
      dryRun: false,
      candidates: [{ uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 }],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: false },
    },
    ctx,
  }), 'need_human');
  assert.equal(clicks.length, 0);
});

test('execute non-dryRun: dedup by uid and ledger prevents repeated writes', async () => {
  const { ctx, clicks } = makeHarness();
  const result = await execute({
    params: {
      dryRun: false,
      candidates: [
        { uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 },
        { uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 },
      ],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: true },
      ledger: [{
        action: 'add_friend',
        scope: 'bot_added',
        status: 'performed',
        target: 'alpha',
        url: 'https://www.facebook.com/alpha',
        at: new Date().toISOString(),
      }],
    },
    ctx,
  });

  assert.equal(clicks.length, 1);
  assert.equal(result.performed.length, 1);
  assert.equal(result.performed[0].action, 'follow');
  assert.equal(result.skipped.some((item) => item.reason === 'duplicate_candidate'), true);
  assert.equal(result.skipped.some((item) => item.reason === 'recent_ledger_action'), true);
});

test('execute non-dryRun: unconfirmed click is recorded as unknown and not retried', async () => {
  const { ctx, clicks } = makeHarness({ noToggle: true });
  const result = await execute({
    params: {
      dryRun: false,
      candidates: [{ uid: 'alpha', profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9 }],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: false },
    },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.performed[0].status, 'unknown');
  assert.equal(result.performed[0].errorCode, 'action_unconfirmed');
  assert.equal(result.counts.unknown, 1);
});

test('criteria: zero/empty conditions cannot bypass the positive-condition gate', () => {
  const candidates = [{
    profileUrl: '/alpha', leadType: 'dealer', confidence: 0.9,
  }];
  expectInputError(() => normalizeParams({ candidates, criteria: { minConfidence: 0 } }));
  expectInputError(() => normalizeParams({ candidates, criteria: { minConfidence: null } }));
  expectInputError(() => normalizeParams({ candidates, criteria: { keywords: [] } }));
  expectInputError(() => normalizeParams({ candidates, criteria: { types: [] } }));
  expectInputError(() => normalizeParams({ candidates, criteria: { sources: [] } }));
  assert.ok(normalizeParams({ candidates, criteria: { types: ['dealer'] } }));
  assert.ok(normalizeParams({ candidates, criteria: { minConfidence: 0.1 } }));
});

test('target verification: unverified profile header produces no click', async () => {
  const { ctx, clicks } = makeHarness({ targetUnverified: true });
  const result = await execute({
    params: {
      dryRun: false,
      candidates: [candidate('alpha', '/alpha')],
      criteria: { types: ['dealer'] },
      actions: { follow: true, addFriend: false },
    },
    ctx,
  });
  assert.equal(clicks.length, 0);
  assert.ok(result.skipped.some((item) => item.reason === 'target_not_verified'));
});

test('post-click read failure: need_human with unknown receipt + result/state', async () => {
  const { ctx, clicks } = makeHarness({ pageStateThrowAfterClick: true });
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
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.ok(error.result, 'need_human must carry a partial result');
      assert.ok(error.state, 'need_human must carry the quota state');
      assert.equal(error.result.performed[0].status, 'unknown');
      assert.ok(error.result.actions.every((action) => action.status !== 'performed'));
      return true;
    },
  );
  assert.equal(clicks.length, 1);
});

test('quota reset attempt: persisted artifactDir state beats quotaUsed=0', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-grow-state-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const stateFile = path.join(dir, 'artifacts', 'state', 'facebook.grow.facebook-main.state.json');
  try {
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify({
      version: 1,
      days: { [new Date().toISOString().slice(0, 10)]: { follow: 40, addFriend: 0 } },
      hours: {},
    }));
    const result = await execute({
      params: {
        dryRun: true,
        artifactDir,
        candidates: [candidate('alpha', '/alpha')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
        dailyQuota: { follow: 40, addFriend: 20 },
        hourlyQuota: { follow: 10, addFriend: 5 },
        quotaUsed: { followDaily: 0, followHourly: 0 },
      },
      ctx: makeHarness().ctx,
    });
    assert.equal(result.planned.length, 0);
    assert.ok(result.skipped.some((item) => item.reason === 'quota_exceeded'));
    assert.equal(result.quotaScope, 'server');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('statePath is rejected for facebook.grow', () => {
  const base = {
    candidates: [candidate('alpha', '/alpha')],
    criteria: { types: ['dealer'] },
  };
  expectInputError(() => normalizeParams({ ...base, statePath: '/tmp/anywhere.json' }));
});

test('click evaluate failure after dispatch records unknown + need_human (no selector_timeout)', async () => {
  const { ctx, clicks } = makeHarness({ throwOnClick: true });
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
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.ok(error.result);
      assert.equal(error.result.performed[0].status, 'unknown');
      assert.equal(error.result.performed[0].errorCode, 'dispatch_unconfirmed');
      assert.ok(error.result.actions.every((action) => action.status !== 'performed'));
      return true;
    },
  );
  assert.equal(clicks.length, 1);
});

test('dryRun consumes in-memory quota but does not persist preview usage', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-grow-dry-state-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const stateFile = path.join(dir, 'artifacts', 'state', 'facebook.grow.facebook-main.state.json');
  try {
    const result = await execute({
      params: {
        dryRun: true,
        artifactDir,
        candidates: [candidate('alpha', '/alpha')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
        dailyQuota: { follow: 10, addFriend: 10 },
        hourlyQuota: { follow: 10, addFriend: 5 },
      },
      ctx: makeHarness().ctx,
    });
    assert.equal(result.planned.length, 1);
    assert.equal(result.quota.follow.dailyUsed, 1);
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(saved.days[today].follow, 0, 'dryRun preview must not be persisted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('persisted quota state caps the second run against the same artifactDir', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-grow-two-run-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  try {
    const first = await execute({
      params: {
        dryRun: false,
        artifactDir,
        candidates: [candidate('alpha', '/alpha')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
        dailyQuota: { follow: 1, addFriend: 1 },
        hourlyQuota: { follow: 10, addFriend: 5 },
      },
      ctx: makeHarness().ctx,
    });
    assert.equal(first.counts.performed, 1);
    assert.equal(first.quota.follow.dailyUsed, 1);

    const secondHarness = makeHarness();
    const second = await execute({
      params: {
        dryRun: false,
        artifactDir,
        candidates: [candidate('bravo', '/bravo')],
        criteria: { types: ['dealer'] },
        actions: { follow: true, addFriend: false },
        dailyQuota: { follow: 1, addFriend: 1 },
        hourlyQuota: { follow: 10, addFriend: 5 },
      },
      ctx: secondHarness.ctx,
    });
    assert.equal(secondHarness.clicks.length, 0);
    assert.equal(second.counts.performed, 0);
    assert.ok(second.skipped.some((item) => item.reason === 'quota_exceeded'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('profile-dir failure releases the trusted-state lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-grow-lock-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const lockFile = path.join(dir, 'artifacts', 'state', 'facebook.grow.facebook-main.state.lock');
  try {
    const ctx = makeHarness({
      sdk: { ensureProfileDir: () => { throw new Error('no profile'); } },
    }).ctx;
    await assert.rejects(
      execute({
        params: {
          dryRun: false,
          artifactDir,
          candidates: [candidate('alpha', '/alpha')],
          criteria: { types: ['dealer'] },
          actions: { follow: true, addFriend: false },
        },
        ctx,
      }),
      (error) => error.code === 'browser_launch_failed',
    );
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ledgerEntry: fixed server shape, add_friend uses bot_added scope', () => {
  const entry = ledgerEntry({
    action: 'add_friend',
    scope: 'bot_added',
    status: 'performed',
    target: 'alpha',
    url: 'https://www.facebook.com/alpha',
    at: '2026-11-22T00:00:00.000Z',
  });
  assert.deepEqual(Object.keys(entry), ['action', 'scope', 'status', 'target', 'url', 'at']);
  assert.equal(entry.scope, 'bot_added');
});
