import test from 'node:test';
import assert from 'node:assert/strict';

import {
  InputError,
  JOIN_GROUP_DAILY_MAX,
  JOIN_GROUP_HOURLY_MAX,
  JOIN_INTERVAL_MAX_MS,
  JOIN_INTERVAL_MIN_MS,
  JOIN_RESULTS,
  buildJoinResult,
  buildQuota,
  bumpJoinState,
  consumeQuota,
  emptyJoinState,
  keywordMatches,
  ledgerEntry,
  matchKeywords,
  matchRiskControlNotice,
  mergeJoinStates,
  nextJoinDelayMs,
  normalizeCandidate,
  normalizeLedger,
  normalizeParams,
  parseGroupUrl,
  parsePrivacy,
  planJoinGroups,
  quotaAvailable,
  quotaUsedFromState,
  serializeQuota,
} from '../src/params.mjs';

function expectInputError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

function candidate(groupId, overrides = {}) {
  return {
    targetType: 'group',
    groupId,
    groupUrl: `https://www.facebook.com/groups/${groupId}`,
    name: `Group ${groupId}`,
    countryCode: null,
    memberCount: null,
    privacy: 'public',
    matchedKeywords: [],
    source: 'explicit',
    cardText: '',
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 参数校验                                                             */
/* ------------------------------------------------------------------ */

test('normalizeParams: groupUrls-only and keywords-only are both valid', () => {
  const byUrl = normalizeParams({ groupUrls: ['https://www.facebook.com/groups/123'] });
  assert.deepEqual(byUrl.groupUrls, ['https://www.facebook.com/groups/123']);
  assert.deepEqual(byUrl.keywords, []);
  assert.equal(byUrl.dryRun, true);
  assert.equal(byUrl.autoJoin, true);
  assert.equal(byUrl.maxJoins, 10);
  assert.equal(byUrl.quota.joinGroup.dailyLimit, 10);
  assert.equal(byUrl.quota.joinGroup.hourlyLimit, 3);

  const byKeyword = normalizeParams({ keywords: ['Used Car Nigeria'] });
  assert.deepEqual(byKeyword.groupUrls, []);
  assert.deepEqual(byKeyword.keywords, ['Used Car Nigeria']);

  expectInputError(() => normalizeParams({}), 'invalid_params');
  expectInputError(() => normalizeParams({ maxJoins: 3 }), 'invalid_params');
});

test('normalizeParams: groupUrls are parsed, deduped and validated', () => {
  const normalized = normalizeParams({
    groupUrls: [
      'https://www.facebook.com/groups/123/',
      'https://m.facebook.com/groups/123',
      'https://www.facebook.com/groups/456',
    ],
  });
  assert.deepEqual(normalized.groupUrls, [
    'https://www.facebook.com/groups/123',
    'https://www.facebook.com/groups/456',
  ]);
  expectInputError(
    () => normalizeParams({ groupUrls: ['https://www.facebook.com/marketplace'] }),
    'url_not_allowed',
  );
  expectInputError(() => normalizeParams({ groupUrls: 'https://www.facebook.com/groups/1' }), 'invalid_params');
});

test('normalizeParams: bounds, booleans, blacklist and statePath', () => {
  assert.equal(normalizeParams({ keywords: ['x'], maxJoins: 1 }).maxJoins, 1);
  assert.equal(normalizeParams({ keywords: ['x'], maxJoins: 10 }).maxJoins, 10);
  expectInputError(() => normalizeParams({ keywords: ['x'], maxJoins: 0 }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['x'], maxJoins: 11 }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['x'], dryRun: 'false' }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['x'], autoJoin: 'yes' }), 'invalid_params');
  expectInputError(() => normalizeParams({ keywords: ['x'], statePath: '/tmp/x.json' }), 'invalid_params');

  const blacklisted = normalizeParams({
    keywords: ['x'],
    blacklist: ['https://www.facebook.com/groups/999', '888'],
  });
  assert.deepEqual(
    blacklisted.blacklist.map((entry) => entry.groupId),
    ['999', '888'],
  );
});

test('normalizeParams: quota can only be lowered below documented maxima', () => {
  const capped = normalizeParams({
    keywords: ['x'],
    dailyQuota: { joinGroup: 999 },
    hourlyQuota: { joinGroup: 999 },
  });
  assert.equal(capped.quota.joinGroup.dailyLimit, JOIN_GROUP_DAILY_MAX);
  assert.equal(capped.quota.joinGroup.hourlyLimit, JOIN_GROUP_HOURLY_MAX);

  const lowered = normalizeParams({
    keywords: ['x'],
    dailyQuota: { joinGroup: 2 },
    hourlyQuota: { joinGroup: 1 },
    quotaUsed: { joinGroupDaily: 1, joinGroupHourly: 1 },
  });
  assert.equal(lowered.quota.joinGroup.dailyLimit, 2);
  assert.equal(lowered.quota.joinGroup.dailyUsed, 1);
});

test('parseGroupUrl: canonicalises and rejects non-group paths', () => {
  assert.deepEqual(parseGroupUrl('https://www.facebook.com/groups/123/'), {
    groupId: '123',
    groupUrl: 'https://www.facebook.com/groups/123',
  });
  expectInputError(() => parseGroupUrl('https://www.facebook.com/share/g/AbCd'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('http://www.facebook.com/groups/123'), 'url_not_allowed');
  expectInputError(() => parseGroupUrl('https://www.facebook.com/groups/feed'), 'url_not_allowed');
});

/* ------------------------------------------------------------------ */
/* 关键词 / 隐私 / 候选                                                  */
/* ------------------------------------------------------------------ */

test('keywordMatches: whole phrase or ≥60% token coverage', () => {
  assert.equal(keywordMatches('Used Car Nigeria', 'Used Cars Nigeria - Buy & Sell'), true);
  assert.equal(keywordMatches('Used Car Nigeria', 'Random Cars'), false);
  assert.equal(keywordMatches('car dealers Lagos', 'Cars for sale Lagos'), true);
  assert.equal(keywordMatches('Toyota', 'Toyota Hilux Owners'), true);
  assert.equal(keywordMatches('二手车 拉各斯', '二手车 拉各斯买卖'), true);
  assert.equal(keywordMatches('', 'anything'), false);
  assert.deepEqual(
    matchKeywords('Used Cars Nigeria · 1.2K members', ['Used Car Nigeria', 'Toyota']),
    ['Used Car Nigeria'],
  );
});

test('parsePrivacy: public / private / unknown from card text', () => {
  assert.equal(parsePrivacy('1.2K members · Public group'), 'public');
  assert.equal(parsePrivacy('Private group · 500 members'), 'private');
  assert.equal(parsePrivacy('私密群组'), 'private');
  assert.equal(parsePrivacy('groupe public'), 'public');
  assert.equal(parsePrivacy(''), 'unknown');
  // 「Private group」夹在分隔符之间仍是标签；疑问句/帮助文案不算。
  assert.equal(parsePrivacy('Group · 500 members · Private group'), 'private');
  assert.equal(parsePrivacy('What is a private group?'), 'unknown');
});

test('normalizeCandidate: parses group identity, keywords, privacy and member count', () => {
  const normalized = normalizeCandidate(
    {
      groupUrl: 'https://www.facebook.com/groups/123',
      name: 'Used Cars Nigeria',
      text: '1.2K members · Public group',
    },
    { keywords: ['Used Car Nigeria'] },
  );
  assert.equal(normalized.groupId, '123');
  assert.equal(normalized.groupUrl, 'https://www.facebook.com/groups/123');
  assert.equal(normalized.name, 'Used Cars Nigeria');
  assert.equal(normalized.memberCount, 1200);
  assert.equal(normalized.privacy, 'public');
  assert.equal(normalized.source, 'search');
  assert.deepEqual(normalized.matchedKeywords, ['Used Car Nigeria']);

  const explicit = normalizeCandidate(
    { groupUrl: 'https://www.facebook.com/groups/42', source: 'explicit' },
    { keywords: ['Used Car Nigeria'] },
  );
  assert.equal(explicit.source, 'explicit');
  assert.deepEqual(explicit.matchedKeywords, []);

  expectInputError(
    () => normalizeCandidate({ groupUrl: 'https://www.facebook.com/groups/1/posts/2' }),
    'url_not_allowed',
  );
});

/* ------------------------------------------------------------------ */
/* 自动加入规则                                                          */
/* ------------------------------------------------------------------ */

test('planJoinGroups: autoJoin=false records every candidate as auto_join_disabled', () => {
  const { planned, decisions } = planJoinGroups({
    candidates: [candidate('1'), candidate('2', { privacy: 'private' })],
    keywords: ['Used Car Nigeria'],
    autoJoin: false,
  });
  assert.deepEqual(planned, []);
  assert.equal(decisions.length, 2);
  assert.equal(decisions.every((d) => d.result === 'not_joined'), true);
  assert.equal(decisions.every((d) => d.statusReason === 'auto_join_disabled'), true);
});

test('planJoinGroups: keyword miss, private, blacklist, ledger and maxJoins', () => {
  const now = new Date('2026-12-01T00:00:00.000Z');
  const { planned, decisions } = planJoinGroups({
    candidates: [
      candidate('1', { source: 'search', matchedKeywords: ['Used Car Nigeria'] }),
      candidate('2', { source: 'search', matchedKeywords: [] }),
      candidate('3', { source: 'search', matchedKeywords: ['Used Car Nigeria'], privacy: 'private' }),
      candidate('4', { source: 'search', matchedKeywords: ['Used Car Nigeria'] }),
      candidate('5', { source: 'search', matchedKeywords: ['Used Car Nigeria'] }),
    ],
    keywords: ['Used Car Nigeria'],
    blacklist: [{ groupId: '4', groupUrl: 'https://www.facebook.com/groups/4' }],
    ledger: [{
      action: 'join_group',
      status: 'done',
      target: '5',
      url: 'https://www.facebook.com/groups/5',
      at: '2026-11-30T00:00:00.000Z',
    }],
    maxJoins: 5,
    now,
  });
  assert.deepEqual(planned.map((c) => c.groupId), ['1']);
  const byId = Object.fromEntries(decisions.map((d) => [d.candidate.groupId, d]));
  assert.equal(byId['2'].statusReason, 'keyword_miss');
  assert.equal(byId['3'].result, 'private');
  assert.equal(byId['3'].statusReason, 'private_group');
  assert.equal(byId['4'].statusReason, 'blacklisted');
  assert.equal(byId['5'].statusReason, 'recent_ledger_action');
});

test('planJoinGroups: explicit groupUrls skip the keyword gate and maxJoins caps attempts', () => {
  const { planned, decisions } = planJoinGroups({
    candidates: [candidate('1'), candidate('2'), candidate('3')],
    keywords: ['Used Car Nigeria'],
    maxJoins: 2,
  });
  assert.deepEqual(planned.map((c) => c.groupId), ['1', '2']);
  const third = decisions.find((d) => d.candidate.groupId === '3');
  assert.equal(third.result, 'not_joined');
  assert.equal(third.statusReason, 'max_joins_reached');
});

test('planJoinGroups: dedupes the same group id and url', () => {
  const { planned } = planJoinGroups({
    candidates: [candidate('1'), candidate('1')],
    maxJoins: 10,
  });
  assert.equal(planned.length, 1);
});

/* ------------------------------------------------------------------ */
/* 配额 / 状态 / 间隔                                                    */
/* ------------------------------------------------------------------ */

test('quota: daily/hourly caps block further joins', () => {
  const quota = buildQuota({
    dailyQuota: { joinGroup: 2 },
    hourlyQuota: { joinGroup: 1 },
  });
  assert.equal(quotaAvailable(quota), true);
  assert.equal(consumeQuota(quota), true);
  assert.equal(quotaAvailable(quota), false);
  assert.equal(consumeQuota(quota), false);
  assert.deepEqual(serializeQuota(quota), {
    joinGroup: {
      dailyUsed: 1,
      dailyLimit: 2,
      hourlyUsed: 1,
      hourlyLimit: 1,
      dailyRemaining: 1,
      hourlyRemaining: 0,
    },
  });
});

test('state: bump + merge keep persisted counters as a floor', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');
  let state = emptyJoinState(now);
  state = bumpJoinState(state, now);
  state = bumpJoinState(state, now);
  const used = quotaUsedFromState(state, now);
  assert.deepEqual(used, { joinGroupDaily: 2, joinGroupHourly: 2 });

  const merged = mergeJoinStates(state, emptyJoinState(now), now);
  assert.equal(quotaUsedFromState(merged, now).joinGroupDaily, 2);
});

test('nextJoinDelayMs: 30–90 seconds', () => {
  assert.equal(JOIN_INTERVAL_MIN_MS, 30000);
  assert.equal(JOIN_INTERVAL_MAX_MS, 90000);
  assert.equal(nextJoinDelayMs(() => 0), 30000);
  assert.equal(nextJoinDelayMs(() => 1), 90000);
  const mid = nextJoinDelayMs(() => 0.5);
  assert.ok(mid >= 30000 && mid <= 90000);
});

test('matchRiskControlNotice detects join limits', () => {
  assert.ok(matchRiskControlNotice("You're temporarily blocked from joining groups."));
  assert.ok(matchRiskControlNotice('We limit how often you can join groups.'));
  assert.ok(matchRiskControlNotice('你暂时被限制加群'));
  assert.equal(matchRiskControlNotice('Toyota Camry for sale'), null);
});

/* ------------------------------------------------------------------ */
/* 台账 / 结果                                                          */
/* ------------------------------------------------------------------ */

test('normalizeLedger accepts top-level and nested group identity', () => {
  const ledger = normalizeLedger([
    { action: 'join_group', status: 'done', target: '1', url: 'https://www.facebook.com/groups/1', at: '2026-11-30T00:00:00.000Z' },
    { action: 'join_group', status: 'done', ledger: { groupId: '2', targetUrl: 'https://www.facebook.com/groups/2' } },
    null,
  ]);
  assert.equal(ledger.length, 2);
  assert.equal(ledger[1].groupId, '2');
  assert.equal(ledger[1].groupUrl, 'https://www.facebook.com/groups/2');
});

test('ledgerEntry: action=join_group with group ledger object', () => {
  const entry = ledgerEntry({
    groupId: '123',
    groupUrl: 'https://www.facebook.com/groups/123',
    groupName: 'Used Cars Nigeria',
    result: 'joined',
    at: '2026-12-01T00:00:00.000Z',
  });
  assert.deepEqual(Object.keys(entry), ['action', 'scope', 'status', 'target', 'url', 'at', 'ledger']);
  assert.equal(entry.action, 'join_group');
  assert.equal(entry.scope, 'group');
  assert.equal(entry.status, 'done');
  assert.deepEqual(entry.ledger, {
    targetType: 'group',
    targetUrl: 'https://www.facebook.com/groups/123',
    groupId: '123',
    groupName: 'Used Cars Nigeria',
    result: 'joined',
  });

  assert.equal(ledgerEntry({ result: 'not_joined' }).status, 'skipped');
  assert.equal(ledgerEntry({ result: 'pending_approval' }).status, 'done');
  assert.equal(ledgerEntry({ result: 'blocked' }).status, 'failed');
});

test('buildJoinResult: fixed shape and result counts', () => {
  const result = buildJoinResult({
    planned: [{ groupId: '1', groupUrl: 'https://www.facebook.com/groups/1' }],
    groups: [
      candidate('1'),
      { candidate: candidate('2'), result: 'private', statusReason: 'private_group' },
      { candidate: candidate('3'), result: 'not_joined', statusReason: 'auto_join_disabled' },
    ],
  });
  assert.deepEqual(Object.keys(result).sort(), [
    'accountRef', 'actions', 'autoJoin', 'counts', 'dryRun', 'groups', 'planned',
    'quota', 'quotaScope', 'site', 'state', 'stateSaveError', 'tookMs', 'warnings',
  ]);
  assert.equal(result.counts.planned, 1);
  assert.equal(result.counts.private, 1);
  assert.equal(result.counts.not_joined, 1);
  assert.equal(JOIN_RESULTS.includes(result.groups[1].result), true);
});
