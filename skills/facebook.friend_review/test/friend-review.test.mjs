// Fixture + mock-SDK coverage for facebook.friend_review.
//
// 覆盖服务端依赖的安全边界：
//   - 只同意满足画像条件的请求
//   - 只清理 ledger scope=bot_added、status=performed 的好友
//   - dryRun 出 removalList 但不点任何按钮；dryRun=true 时 confirmRemove 也不能绕过
//   - dryRun=false 未 confirmRemove 时只回 blocked_confirm_required 清单
//   - 解除好友不可逆：只点一次，结果不确定时 needHuman 且不重试
//   - 配额 20/小时、100/天；风控 -> need_human
//   - 日志不含 cookie / password

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  REVIEW_DAILY_MAX,
  REVIEW_HOURLY_MAX,
  botAddedIndex,
  buildReviewQuota,
  consumeReviewQuota,
  ledgerEntry,
  matchRiskControlNotice,
  nextDelayMs,
  normalizeFriend,
  normalizeParams,
  planFriendCleanup,
  planRequestAccepts,
  reviewQuotaAvailable,
} from '../src/params.mjs';
import { classifyPerson, matchesCriteria } from '../src/criteria.mjs';
import { execute } from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'friend-review.json');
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
  unavailable: false,
  noRequests: false,
  noFriends: false,
  alertText: '',
  bodyText: '',
});

function makeHarness(opts = {}) {
  const calls = [];
  const requestClicks = [];
  const unfriendSteps = [];
  const logs = [];
  let currentUrl = 'about:blank';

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
      if (name === 'readReviewPageState') {
        return opts.pageState ? opts.pageState(currentUrl) : { ...DEFAULT_PAGE_STATE };
      }
      if (name === 'extractFriendRequests') {
        return opts.requests ?? fixture.requests;
      }
      if (name === 'extractManagedFriends') {
        return opts.friends ?? fixture.friends;
      }
      if (name === 'clickRequestAction') {
        requestClicks.push({ ...arg, url: currentUrl });
        return opts.clickRequest ? opts.clickRequest(arg, currentUrl) : { found: true, clicked: true };
      }
      if (name === 'verifyRequestHandled') {
        return opts.verifyRequest ? opts.verifyRequest(arg, currentUrl) : true;
      }
      if (name === 'openFriendMenu'
        || name === 'clickUnfriendMenuItem'
        || name === 'confirmUnfriendDialog') {
        unfriendSteps.push({ step: name, url: currentUrl, arg });
        if (opts.throwOnStep === name) throw new Error(`${name} exploded`);
        return opts.unfriendStep ? opts.unfriendStep(name, currentUrl) : { found: true, clicked: true };
      }
      if (name === 'verifyUnfriended') {
        return opts.verifyUnfriend ? opts.verifyUnfriend(currentUrl) : true;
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
    // Runner-injected trusted source for destructive decisions.
    trustedLedger: opts.trustedLedger,
  };

  return { ctx, calls, requestClicks, unfriendSteps, logs };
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

function baseParams(overrides = {}) {
  return {
    dryRun: false,
    confirmRemove: true,
    accept: { enabled: false },
    ledger: fixture.ledger,
    ...overrides,
  };
}

function trustedLedger(entries = fixture.ledger) {
  return { entries, accountRef: 'facebook-main', companyId: 'test-company' };
}

test('identity and manifest contract', () => {
  assert.equal(manifest.id, 'facebook.friend_review');
  assert.equal(manifest.version, '0.1.2');
  assert.equal(manifest.sideEffects, true);
  assert.equal(manifest.accountRef, 'facebook-main');
  const dryRun = manifest.params.find((param) => param.name === 'dryRun');
  assert.equal(dryRun.default, true);
  assert.deepEqual(manifest.files, [
    'icon.svg',
    'src/criteria.mjs',
    'src/params.mjs',
    'src/skill.mjs',
    'src/state.mjs',
  ]);
});

test('normalizeParams: safe defaults and bot_added-only scope', () => {
  const normalized = normalizeParams({});
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.confirmRemove, false);
  assert.equal(normalized.accept.enabled, true);
  assert.equal(normalized.accept.criteria.minConfidence, 0.6);
  assert.equal(normalized.unfriend.enabled, false);
  assert.equal(normalized.unfriend.scope, 'bot_added');
  assert.equal(normalized.unfriend.minAgeDays, 30);
  assert.equal(normalized.unfriend.keepIfInteracted, true);
  assert.equal(normalized.quota.hourlyLimit, REVIEW_HOURLY_MAX);
  assert.equal(normalized.quota.dailyLimit, REVIEW_DAILY_MAX);

  expectInputError(() => normalizeParams({ unfriend: { scope: 'all' } }));
  expectInputError(() => normalizeParams({ unfriend: { scope: 'friends' } }));
  expectInputError(() => normalizeParams({ unfriend: { minAgeDays: 0 } }));
  expectInputError(() => normalizeParams({ accept: { types: ['nope'] } }));
});

test('quota: shared 20/hour and 100/day cap', () => {
  const quota = buildReviewQuota({
    hourlyQuota: 20,
    dailyQuota: 100,
    quotaUsed: { reviewHourly: 19, reviewDaily: 99 },
  });
  assert.equal(reviewQuotaAvailable(quota), true);
  assert.equal(consumeReviewQuota(quota), true);
  assert.equal(reviewQuotaAvailable(quota), false);
  assert.equal(consumeReviewQuota(quota), false);

  const clamped = buildReviewQuota({ hourlyQuota: 999, dailyQuota: 999 });
  assert.equal(clamped.hourlyLimit, 20);
  assert.equal(clamped.dailyLimit, 100);
});

test('classifyPerson: dealer / buyer_intent / no-signal', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  const dealer = classifyPerson({
    headline: 'Car dealer in Lagos | Tokunbo cars',
    posts: [{
      text: '2019 Toyota Camry for sale, price N8,500,000',
      postedAt: '2 hours ago',
    }],
    now,
  });
  assert.equal(dealer.leadType, 'dealer');
  assert.ok(dealer.confidence >= 0.6);

  const buyer = classifyPerson({
    headline: 'Looking for a car',
    posts: [{
      text: 'I want to buy a Toyota Camry, my budget is 5m',
      postedAt: '1 hour ago',
    }],
    now,
  });
  assert.equal(buyer.leadType, 'buyer_intent');
  assert.ok(buyer.confidence >= 0.6);

  const noise = classifyPerson({ headline: 'Software engineer', posts: [], now });
  assert.equal(noise.leadType, '');
});

test('botAddedIndex: only performed bot_added add_friend/friend_request entries', () => {
  const index = botAddedIndex(fixture.ledger);
  assert.equal(index.has('old-buyer'), true);
  assert.equal(index.has('old-dealer'), true);
  assert.equal(index.has('human-buyer'), false);
  assert.equal(index.has('planned-buyer'), false);

  const withFriendRequest = botAddedIndex([{
    action: 'friend_request',
    scope: 'bot_added',
    status: 'performed',
    target: 'x',
    url: 'https://www.facebook.com/x',
  }]);
  assert.equal(withFriendRequest.has('x'), true);

  const unknownStatus = botAddedIndex([{
    action: 'add_friend', scope: 'bot_added', status: 'unknown', target: 'x',
  }]);
  assert.equal(unknownStatus.has('x'), false);
});

test('planRequestAccepts: only criteria-matched requests are accepted', () => {
  const params = normalizeParams({});
  const { planned, skipped } = planRequestAccepts({
    requests: fixture.requests,
    accept: params.accept,
    now: new Date(),
  });
  assert.deepEqual(planned.map((item) => item.target), ['req-dealer', 'req-buyer']);
  const reasons = Object.fromEntries(skipped.map((item) => [item.target, item.reason]));
  assert.equal(reasons['req-noise'], 'no_signal');
  assert.equal(reasons['req-low'], 'criteria_not_met');
});

test('planFriendCleanup: only bot_added non-matching friends enter removalList', () => {
  const params = normalizeParams({ unfriend: { enabled: true } });
  const { removalList, skipped } = planFriendCleanup({
    friends: fixture.friends,
    botAdded: botAddedIndex(fixture.ledger),
    unfriend: params.unfriend,
    now: new Date(),
  });

  assert.deepEqual(removalList.map((item) => item.target), ['old-buyer']);
  assert.equal(removalList[0].leadType, 'buyer_intent');
  assert.equal(removalList[0].reason, 'no_longer_matches');
  assert.ok(removalList[0].friendSinceDays >= 30, 'age is derived from the bot_added ledger timestamp');
  assert.ok(Array.isArray(removalList[0].signals));

  const reasons = Object.fromEntries(skipped.map((item) => [item.target, item.reason]));
  assert.equal(reasons['old-dealer'], 'still_matches');
  assert.equal(reasons['old-buyer-interacted'], 'interacted');
  assert.equal(reasons['old-buyer-new'], 'too_new');
  assert.equal(reasons['old-buyer-unknown'], 'friend_since_unknown');
  assert.equal(reasons['human-buyer'], 'not_bot_added');
  assert.equal(reasons['planned-buyer'], 'not_bot_added');
});

test('plan functions dedupe requests and friends by uid/profileUrl', () => {
  const params = normalizeParams({ unfriend: { enabled: true } });
  const request = fixture.requests[0];
  const requestPlan = planRequestAccepts({
    requests: [request, { ...request }],
    accept: params.accept,
    now: new Date(),
  });
  assert.equal(requestPlan.planned.length, 1);
  assert.equal(requestPlan.skipped[0].reason, 'duplicate_request');

  const friend = fixture.friends[1];
  const cleanup = planFriendCleanup({
    friends: [friend, { ...friend }],
    botAdded: botAddedIndex(fixture.ledger),
    unfriend: params.unfriend,
    now: new Date(),
  });
  assert.equal(cleanup.removalList.length, 1);
  assert.equal(cleanup.skipped.some((item) => item.reason === 'duplicate_friend'), true);
});

test('execute dryRun: explicit removal list, zero clicks, even with confirmRemove=true', async () => {
  const { ctx, requestClicks, unfriendSteps, logs } = makeHarness();
  const result = await execute({
    params: {
      dryRun: true,
      confirmRemove: true,
      ledger: fixture.ledger,
      unfriend: { enabled: true, scope: 'bot_added' },
    },
    ctx,
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.confirmRequired, false);
  assert.equal(requestClicks.length, 0);
  assert.equal(unfriendSteps.length, 0);
  assert.equal(result.counts.requestsSeen, 4);
  assert.equal(result.counts.requestsPlanned, 2);
  assert.equal(result.counts.removalsPlanned, 1);
  assert.deepEqual(result.removalList.map((item) => [item.target, item.status]), [
    ['old-buyer', 'planned'],
  ]);
  assert.equal(result.actions.every((entry) => entry.status === 'planned'), true);
  assert.equal(
    result.skipped.some((item) => item.reason === 'not_bot_added' && item.target === 'human-buyer'),
    true,
  );
  assert.equal(logs.some((entry) => /cookie|password|passwd|sessionid|xs=/i.test(entry.message)), false);
});

test('execute non-dryRun without confirmRemove: accepts requests but blocks removals', async () => {
  const { ctx, requestClicks, unfriendSteps } = makeHarness({
    trustedLedger: trustedLedger(),
  });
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

  assert.equal(result.confirmRequired, true);
  assert.equal(requestClicks.length, 2);
  assert.equal(result.counts.requestsAccepted, 2);
  assert.equal(unfriendSteps.length, 0);
  assert.equal(result.removalList.length, 1);
  assert.equal(result.removalList[0].status, 'blocked_confirm_required');
  assert.equal(result.counts.removalsBlocked, 1);
  assert.equal(result.counts.removalsPerformed, 0);
});

test('execute confirmRemove=true removes only the bot_added target', async () => {
  const { ctx, requestClicks, unfriendSteps } = makeHarness({
    trustedLedger: trustedLedger(),
  });
  const result = await execute({
    params: baseParams({
      unfriend: { enabled: true, scope: 'bot_added' },
    }),
    ctx,
  });

  assert.equal(requestClicks.length, 0);
  assert.equal(unfriendSteps.length, 3);
  assert.equal(unfriendSteps.every((step) => step.url === 'https://www.facebook.com/old-buyer'), true);
  assert.equal(result.confirmRequired, false);
  assert.equal(result.counts.removalsPerformed, 1);
  assert.equal(result.removalList[0].status, 'performed');
  assert.deepEqual(
    result.actions.map((entry) => `${entry.action}:${entry.scope}:${entry.status}`),
    ['unfriend:bot_added:done'],
  );
});

test('execute refuses to remove friends that are not bot_added', async () => {
  const { ctx, unfriendSteps } = makeHarness({
    friends: fixture.friends.filter((friend) => ['human-buyer', 'planned-buyer'].includes(friend.uid)),
    trustedLedger: trustedLedger(),
  });
  const result = await execute({
    params: baseParams({
      unfriend: { enabled: true, scope: 'bot_added' },
    }),
    ctx,
  });

  assert.equal(unfriendSteps.length, 0);
  assert.equal(result.removalList.length, 0);
  assert.equal(result.counts.removalsPerformed, 0);
  assert.deepEqual(
    result.skipped.filter((item) => item.action === 'unfriend').map((item) => item.reason),
    ['not_bot_added', 'not_bot_added'],
  );
});

test('execute: unconfirmed removal stops, sets needHuman and never retries', async () => {
  const { ctx, unfriendSteps } = makeHarness({
    verifyUnfriend: () => false,
    trustedLedger: trustedLedger(),
  });
  const result = await execute({
    params: baseParams({
      unfriend: { enabled: true, scope: 'bot_added' },
    }),
    ctx,
  });

  assert.equal(result.needHuman, true);
  assert.equal(result.removalList[0].status, 'unknown');
  assert.equal(result.counts.removalsUnknown, 1);
  assert.equal(unfriendSteps.filter((step) => step.step === 'openFriendMenu').length, 1);
  assert.equal(
    result.skipped.some((item) => item.reason === 'stopped_after_unconfirmed_removal'),
    true,
  );
});

test('execute: risk-control stops with need_human before any click', async () => {
  const { ctx, requestClicks, unfriendSteps } = makeHarness({
    pageState: () => ({
      ...DEFAULT_PAGE_STATE,
      alertText: "You're temporarily blocked from sending friend requests.",
    }),
  });
  await expectSkillError(execute({
    params: {
      dryRun: false,
      ledger: fixture.ledger,
      accept: { enabled: true },
      unfriend: { enabled: true, scope: 'bot_added' },
      confirmRemove: true,
    },
    ctx,
  }), 'need_human');
  assert.equal(requestClicks.length, 0);
  assert.equal(unfriendSteps.length, 0);
});

test('execute: quota exhaustion skips both accepts and removals', async () => {
  const { ctx, requestClicks, unfriendSteps } = makeHarness({
    trustedLedger: trustedLedger(),
  });
  const result = await execute({
    params: {
      dryRun: false,
      confirmRemove: true,
      ledger: fixture.ledger,
      accept: { enabled: true },
      unfriend: { enabled: true, scope: 'bot_added' },
      quotaUsed: { reviewHourly: 20, reviewDaily: 100 },
    },
    ctx,
  });

  assert.equal(requestClicks.length, 0);
  assert.equal(unfriendSteps.length, 0);
  assert.equal(result.counts.requestsAccepted, 0);
  assert.equal(result.removalList[0].status, 'blocked_quota_exceeded');
  assert.equal(result.skipped.some((item) => item.reason === 'quota_exceeded'), true);
});

test('execute: login wall is need_human, never auto-login', async () => {
  const { ctx, requestClicks } = makeHarness({ loginWall: true });
  await expectSkillError(execute({
    params: { dryRun: false, accept: { enabled: true }, ledger: fixture.ledger },
    ctx,
  }), 'need_human');
  assert.equal(requestClicks.length, 0);
});

test('matchesCriteria: keywords are enforced', () => {
  const dealer = {
    leadType: 'dealer',
    confidence: 0.8,
    signals: [{ text: 'Toyota for sale in Lagos' }],
  };
  assert.equal(matchesCriteria(dealer, {
    types: ['dealer'], minConfidence: 0.6, keywords: ['toyota'],
  }, { name: 'Alpha Motors' }), true);
  assert.equal(matchesCriteria(dealer, {
    types: ['dealer'], minConfidence: 0.6, keywords: ['honda'],
  }, { name: 'Alpha Motors' }), false);
});

test('ledgerEntry: fixed server shape for accept and unfriend scopes', () => {
  const accept = ledgerEntry({
    action: 'accept', scope: 'friend_request', status: 'performed', target: 'x', url: 'https://www.facebook.com/x',
  });
  const unfriend = ledgerEntry({
    action: 'unfriend', scope: 'bot_added', status: 'performed', target: 'y', url: 'https://www.facebook.com/y',
  });
  assert.deepEqual(Object.keys(accept), ['action', 'scope', 'status', 'target', 'url', 'at']);
  assert.deepEqual(Object.keys(unfriend), ['action', 'scope', 'status', 'target', 'url', 'at']);
});

test('nextDelayMs: friend review intervals stay within 10–30s', () => {
  assert.equal(nextDelayMs(() => 0), 10000);
  assert.equal(nextDelayMs(() => 1), 30000);
  const mid = nextDelayMs(() => 0.5);
  assert.ok(mid >= 10000 && mid <= 30000);
});

test('forged caller ledger never triggers an unfriend', async () => {
  const { ctx, unfriendSteps } = makeHarness(); // no ctx.trustedLedger
  const result = await execute({
    params: {
      dryRun: false,
      confirmRemove: true,
      accept: { enabled: false },
      unfriend: { enabled: true, scope: 'bot_added' },
      ledger: fixture.ledger, // attacker-supplied
    },
    ctx,
  });
  assert.equal(unfriendSteps.length, 0);
  assert.equal(result.needHuman, true);
  assert.equal(result.ledgerTrust, 'untrusted');
  assert.equal(result.unfriend.blockedReason, 'blocked_ledger_untrusted');
  assert.equal(result.counts.removalsPerformed, 0);
});

test('statePath is rejected for facebook.friend_review', () => {
  expectInputError(() => normalizeParams({ statePath: '/tmp/anywhere.json' }));
});

test('confirm dispatch error records unknown + needHuman, never selector_timeout', async () => {
  const { ctx } = makeHarness({
    trustedLedger: trustedLedger(),
    throwOnStep: 'confirmUnfriendDialog',
  });
  const result = await execute({
    params: baseParams({ unfriend: { enabled: true, scope: 'bot_added' } }),
    ctx,
  });
  assert.equal(result.needHuman, true);
  assert.equal(result.removalList[0].status, 'unknown');
  assert.equal(result.performed[0].status, 'unknown');
  assert.deepEqual(
    result.actions.map((entry) => entry.status),
    ['failed'],
  );
});

test('unfriend confirm dialog receives the target name for verification', async () => {
  const { ctx, unfriendSteps } = makeHarness({ trustedLedger: trustedLedger() });
  await execute({
    params: baseParams({ unfriend: { enabled: true, scope: 'bot_added' } }),
    ctx,
  });
  const confirm = unfriendSteps.find((step) => step.step === 'confirmUnfriendDialog');
  assert.equal(confirm.arg.name, 'Old Buyer');
});

test('keepIfInteracted fails closed when interaction state is unknown', () => {
  const now = new Date();
  const botAdded = botAddedIndex([{
    action: 'add_friend', scope: 'bot_added', status: 'performed',
    target: 'unknown-interact', url: 'https://www.facebook.com/unknown-interact',
    at: new Date(now.getTime() - 60 * 24 * 3600 * 1000).toISOString(),
  }]);
  const unfriend = normalizeParams({ unfriend: { enabled: true, types: ['dealer'] } }).unfriend;
  const friend = normalizeFriend({
    uid: 'unknown-interact',
    profileUrl: '/unknown-interact',
    headline: 'Looking for a car',
    friendSinceDays: 60,
    interacted: null,
  }, 0, now);
  const { removalList, skipped } = planFriendCleanup({ friends: [friend], botAdded, unfriend, now });
  assert.equal(removalList.length, 0);
  assert.ok(skipped.some((item) => item.reason === 'interacted'));
});

test('empty requests list without an explicit empty marker is a failure, not zero', async () => {
  const { ctx } = makeHarness({
    requests: [],
    trustedLedger: trustedLedger(),
    pageState: () => ({ ...DEFAULT_PAGE_STATE, noRequests: false }),
  });
  await expectSkillError(execute({
    params: { dryRun: false, accept: { enabled: true }, unfriend: { enabled: false } },
    ctx,
  }), 'page_load_timeout');
});

test('persisted review quota caps the second run against the same artifactDir', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-fr-two-run-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  try {
    const first = await execute({
      params: {
        dryRun: false,
        artifactDir,
        accept: { enabled: true },
        unfriend: { enabled: false },
        dailyQuota: 1,
        hourlyQuota: 20,
      },
      ctx: makeHarness().ctx,
    });
    assert.equal(first.counts.requestsAccepted, 1);
    assert.equal(first.quota.dailyUsed, 1);

    const secondHarness = makeHarness();
    const second = await execute({
      params: {
        dryRun: false,
        artifactDir,
        accept: { enabled: true },
        unfriend: { enabled: false },
        dailyQuota: 1,
        hourlyQuota: 20,
      },
      ctx: secondHarness.ctx,
    });
    assert.equal(secondHarness.requestClicks.length, 0);
    assert.equal(second.counts.requestsAccepted, 0);
    assert.ok(second.skipped.some((item) => item.reason === 'quota_exceeded'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('profile-dir failure releases the trusted-state lock and maps to browser_launch_failed', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-fr-lock-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const lockFile = path.join(
    dir, 'artifacts', 'state', 'facebook.friend_review.facebook-main.state.lock',
  );
  try {
    const { ctx } = makeHarness({
      sdk: { ensureProfileDir: () => { throw new Error('no profile'); } },
    });
    await expectSkillError(execute({
      params: {
        dryRun: false,
        artifactDir,
        accept: { enabled: true },
        unfriend: { enabled: false },
      },
      ctx,
    }), 'browser_launch_failed');
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('matchRiskControlNotice detects friend-review limits', () => {
  assert.ok(matchRiskControlNotice("You're temporarily blocked from sending friend requests."));
  assert.ok(matchRiskControlNotice('We limit how often you can remove friends.'));
  assert.ok(matchRiskControlNotice('你暂时被限制加好友'));
  assert.equal(matchRiskControlNotice('Toyota Camry for sale'), null);
});
