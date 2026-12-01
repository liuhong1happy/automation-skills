// Fixture + mock-SDK coverage for facebook.join_groups.
//
// 覆盖：
//   - manifest / 入口 / 静态安全
//   - dryRun 只出计划：不启动浏览器（显式 groupUrls）、不点任何按钮
//   - keywords 发现 → 关键词命中 / 私密群过滤
//   - autoJoin=false 全部 not_joined + auto_join_disabled
//   - 加入结果 joined / pending_approval / requires_questions / private / already_member / blocked
//   - 配额拒绝、maxJoins、台账去重、风控 need_human
//   - social_action 台账 action=join_group + ledger {targetType,targetUrl,groupId,groupName,result}
//   - 可信配额状态持久化

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'facebook.join_groups';
const manifest = JSON.parse(await readFile(path.join(SKILL_DIR, 'manifest.json'), 'utf8'));

const DEFAULT_PAGE_STATE = Object.freeze({
  checkpoint: false,
  loginForm: false,
  hasMain: true,
  alertText: '',
  bodyText: '',
});

const DEFAULT_GROUP_STATE = Object.freeze({
  checkpoint: false,
  loginForm: false,
  hasMain: true,
  alertText: '',
  bodyText: '',
  isPrivate: false,
  isMember: false,
  pending: false,
  joinButtons: 1,
  questions: false,
  terms: false,
  blockedMessage: false,
  dialogText: '',
});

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

function pagePath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

function makeHarness(opts = {}) {
  const calls = [];
  const clicks = [];
  const logs = [];
  const states = new Map();
  let currentUrl = 'about:blank';

  const stateFor = (url) => {
    if (!states.has(url)) {
      const initial = typeof opts.groupState === 'function'
        ? opts.groupState(url) ?? {}
        : opts.groupState ?? {};
      states.set(url, { ...DEFAULT_GROUP_STATE, ...initial });
    }
    return states.get(url);
  };

  const page = {
    async goto(url) {
      calls.push({ kind: 'goto', url });
      currentUrl = opts.loginWall ? 'https://www.facebook.com/login?next=%2F' : url;
    },
    url() {
      return currentUrl;
    },
    async waitForSelector() {
      if (opts.waitForSelectorThrows) throw new Error('selector timeout');
      return {};
    },
    async evaluate(fn, arg) {
      const name = typeof fn === 'function' ? fn.name : String(fn);
      calls.push({ kind: 'evaluate', name, arg });
      if (name === 'readJoinPageState') {
        return opts.pageState
          ? opts.pageState({ url: currentUrl, calls, clicks })
          : { ...DEFAULT_PAGE_STATE };
      }
      if (name === 'readGroupState') {
        return { ...stateFor(currentUrl) };
      }
      if (name === 'extractGroupSearchResults') {
        const query = new URL(currentUrl).searchParams.get('q') ?? '';
        return { results: opts.searchResults?.[query] ?? [] };
      }
      if (name === 'clickJoinButton') {
        clicks.push({ url: currentUrl });
        if (opts.throwOnClick) throw new Error('click evaluate exploded');
        if (opts.noClick) return { found: false, clicked: false };
        const outcome = typeof opts.outcome === 'function'
          ? opts.outcome({ url: currentUrl, clicks })
          : (opts.outcome ?? 'joined');
        const state = stateFor(currentUrl);
        if (outcome === 'joined') {
          state.isMember = true;
          state.joinButtons = 0;
        } else if (outcome === 'pending') {
          state.pending = true;
          state.joinButtons = 0;
        } else if (outcome === 'questions') {
          state.questions = true;
          state.joinButtons = 0;
          state.dialogText = 'Answer the questions';
        } else if (outcome === 'terms') {
          state.terms = true;
          state.joinButtons = 0;
          state.dialogText = 'Agree to the group rules';
        } else if (outcome === 'blocked') {
          state.blockedMessage = true;
          state.joinButtons = 0;
        }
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

  return { ctx, calls, clicks, logs };
}

function expectSkillError(promise, code) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof FakeSkillError, `expected SkillError, got ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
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

const GROUPS = [
  'https://www.facebook.com/groups/1001',
  'https://www.facebook.com/groups/1002',
  'https://www.facebook.com/groups/1003',
];

/* ------------------------------------------------------------------ */
/* manifest / entry / static safety                                     */
/* ------------------------------------------------------------------ */

test('manifest: identity, sideEffects, dryRun default and files match disk', async () => {
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, SKILL_ID);
  assert.equal(path.basename(SKILL_DIR), manifest.id);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok([...manifest.summary].length <= 140);
  assert.equal(manifest.category, 'publish');
  assert.equal(manifest.executor, 'sidecar');
  assert.equal(manifest.entry, 'src/skill.mjs');
  assert.equal(manifest.sideEffects, true);
  assert.equal(manifest.accountRef, 'facebook-main');
  assert.deepEqual(manifest.files, packageFiles(await walk(SKILL_DIR)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));

  const params = new Map(manifest.params.map((param) => [param.name, param]));
  assert.equal(params.get('dryRun').default, true);
  assert.equal(params.get('autoJoin').default, true);
  assert.equal(params.get('maxJoins').default, 10);
  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length);
});

test('manifest: entry exports id/version/execute matching manifest', async () => {
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no dynamic code/cookies/credentials and facebook-only literals', async () => {
  for (const rel of await walk(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, rel);
    assert.doesNotMatch(source, /document\.cookie/i, rel);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, rel);
    for (const match of source.matchAll(/https?:\/\/([^/'"`$\s]+)/g)) {
      assert.match(match[1], /(?:^|\.)facebook\.com$/i, `${rel} has non-Facebook host ${match[1]}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* dryRun                                                              */
/* ------------------------------------------------------------------ */

test('dryRun (explicit groupUrls): plans only, no browser and no button click', async () => {
  const { ctx, calls, clicks } = makeHarness();
  const result = await execute({
    params: { groupUrls: GROUPS.slice(0, 2) },
    ctx,
  });

  assert.equal(result.dryRun, true);
  assert.equal(calls.some((call) => call.kind === 'launch'), false);
  assert.equal(clicks.length, 0);
  assert.deepEqual(result.planned.map((g) => g.groupId), ['1001', '1002']);
  assert.equal(result.counts.planned, 2);
  assert.equal(result.groups.every((g) => g.result === 'not_joined'), true);
  assert.equal(result.groups.every((g) => g.statusReason === 'dry_run'), true);
  assert.equal(result.actions.every((action) => action.status === 'planned'), true);
  assert.equal(result.actions[0].action, 'join_group');
  assert.equal(result.actions[0].ledger.targetType, 'group');
});

test('dryRun (keywords): discovers groups, filters keyword miss/private, clicks nothing', async () => {
  const { ctx, calls, clicks } = makeHarness({
    searchResults: {
      'Used Car Nigeria': [
        {
          groupId: '2001',
          groupUrl: 'https://www.facebook.com/groups/2001',
          name: 'Used Cars Nigeria',
          text: '1.2K members · Public group',
        },
        {
          groupId: '2002',
          groupUrl: 'https://www.facebook.com/groups/2002',
          name: 'Random Cars',
          text: '5K members · Public group',
        },
        {
          groupId: '2003',
          groupUrl: 'https://www.facebook.com/groups/2003',
          name: 'Used Car Nigeria Private',
          text: '900 members · Private group',
        },
      ],
    },
  });

  const result = await execute({
    params: { keywords: ['Used Car Nigeria'] },
    ctx,
  });

  assert.equal(calls.some((call) => call.kind === 'launch'), true);
  assert.equal(clicks.length, 0);
  assert.deepEqual(result.planned.map((g) => g.groupId), ['2001']);
  const byId = Object.fromEntries(result.groups.map((g) => [g.groupId, g]));
  assert.equal(byId['2001'].statusReason, 'dry_run');
  assert.equal(byId['2002'].result, 'not_joined');
  assert.equal(byId['2002'].statusReason, 'keyword_miss');
  assert.equal(byId['2003'].result, 'private');
  assert.equal(byId['2003'].statusReason, 'private_group');
});

test('dryRun: quota preview rejects candidates beyond the daily cap', async () => {
  const { ctx, clicks } = makeHarness();
  const result = await execute({
    params: {
      groupUrls: GROUPS.slice(0, 2),
      dailyQuota: { joinGroup: 1 },
      hourlyQuota: { joinGroup: 3 },
    },
    ctx,
  });
  assert.equal(clicks.length, 0);
  assert.deepEqual(result.planned.map((g) => g.groupId), ['1001']);
  assert.ok(result.groups.some((g) => g.statusReason === 'quota_exceeded'));
});

/* ------------------------------------------------------------------ */
/* autoJoin=false                                                       */
/* ------------------------------------------------------------------ */

test('autoJoin=false: every candidate is not_joined/auto_join_disabled and no click', async () => {
  const { ctx, calls, clicks } = makeHarness();
  const result = await execute({
    params: { groupUrls: GROUPS, autoJoin: false, dryRun: false },
    ctx,
  });
  assert.equal(calls.some((call) => call.kind === 'launch'), false);
  assert.equal(clicks.length, 0);
  assert.equal(result.autoJoin, false);
  assert.equal(result.planned.length, 0);
  assert.equal(result.groups.length, 3);
  assert.equal(result.groups.every((g) => g.result === 'not_joined'), true);
  assert.equal(result.groups.every((g) => g.statusReason === 'auto_join_disabled'), true);
  assert.equal(result.actions.length, 0);
});

/* ------------------------------------------------------------------ */
/* 真实加入结果                                                          */
/* ------------------------------------------------------------------ */

test('join: confirmed member -> joined + social_action done with group ledger', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'joined' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });

  assert.equal(clicks.length, 1);
  assert.equal(result.counts.joined, 1);
  assert.equal(result.groups[0].result, 'joined');
  assert.ok(result.groups[0].joinedAt);
  assert.deepEqual(result.actions.map((a) => `${a.action}:${a.scope}:${a.status}`), [
    'join_group:group:done',
  ]);
  assert.deepEqual(result.actions[0].ledger, {
    targetType: 'group',
    targetUrl: GROUPS[0],
    groupId: '1001',
    groupName: null,
    result: 'joined',
  });
});

test('join: request submitted -> pending_approval', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'pending' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.groups[0].result, 'pending_approval');
  assert.equal(result.counts.pending_approval, 1);
  assert.equal(result.actions[0].status, 'done');
});

test('join: membership questions -> requires_questions, never answers/submits', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'questions' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.groups[0].result, 'requires_questions');
  assert.equal(result.groups[0].statusReason, 'requires_questions');
  assert.equal(result.actions[0].status, 'skipped');
});

test('join: terms/rules dialog -> requires_questions + terms_required', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'terms' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.groups[0].result, 'requires_questions');
  assert.equal(result.groups[0].statusReason, 'terms_required');
});

test('join: private group is never clicked', async () => {
  const { ctx, clicks } = makeHarness({
    groupState: () => ({ isPrivate: true, joinButtons: 0 }),
  });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 0);
  assert.equal(result.groups[0].result, 'private');
  assert.equal(result.groups[0].statusReason, 'private_group');
  assert.equal(result.actions.length, 0);
});

test('join: already a member is recorded without clicking', async () => {
  const { ctx, clicks } = makeHarness({
    groupState: () => ({ isMember: true, joinButtons: 0 }),
  });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 0);
  assert.equal(result.groups[0].result, 'already_member');
  assert.equal(result.groups[0].statusReason, 'already_member');
});

test('join: blocked after click -> blocked + failed ledger', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'blocked' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.groups[0].result, 'blocked');
  assert.equal(result.groups[0].statusReason, 'blocked');
  assert.equal(result.actions[0].status, 'failed');
  assert.equal(result.actions[0].ledger.result, 'blocked');
});

test('join: unconfirmed click is recorded as not_joined and not retried', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'unconfirmed' });
  const result = await execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.groups[0].result, 'not_joined');
  assert.equal(result.groups[0].statusReason, 'join_unconfirmed');
});

/* ------------------------------------------------------------------ */
/* 配额 / maxJoins / 台账去重                                            */
/* ------------------------------------------------------------------ */

test('join: quota blocks the second group before any click', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'joined' });
  const result = await execute({
    params: {
      groupUrls: GROUPS.slice(0, 2),
      dryRun: false,
      dailyQuota: { joinGroup: 1 },
      hourlyQuota: { joinGroup: 3 },
    },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.counts.joined, 1);
  assert.ok(result.groups.some((g) => g.statusReason === 'quota_exceeded'));
});

test('join: hourly quota blocks the second group before any click', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'joined' });
  const result = await execute({
    params: {
      groupUrls: GROUPS.slice(0, 2),
      dryRun: false,
      dailyQuota: { joinGroup: 10 },
      hourlyQuota: { joinGroup: 1 },
    },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.equal(result.counts.joined, 1);
  assert.ok(result.groups.some((g) => g.statusReason === 'quota_exceeded'));
});

test('join: maxJoins caps the number of attempts', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'joined' });
  const result = await execute({
    params: { groupUrls: GROUPS, dryRun: false, maxJoins: 1 },
    ctx,
  });
  assert.equal(clicks.length, 1);
  assert.ok(result.groups.some((g) => g.statusReason === 'max_joins_reached'));
});

test('join: recent ledger join_group blocks a repeat attempt', async () => {
  const { ctx, clicks } = makeHarness({ outcome: 'joined' });
  const result = await execute({
    params: {
      groupUrls: [GROUPS[0]],
      dryRun: false,
      ledger: [{
        action: 'join_group',
        status: 'done',
        target: '1001',
        url: GROUPS[0],
        at: new Date().toISOString(),
      }],
    },
    ctx,
  });
  assert.equal(clicks.length, 0);
  assert.equal(result.groups[0].result, 'not_joined');
  assert.equal(result.groups[0].statusReason, 'recent_ledger_action');
});

/* ------------------------------------------------------------------ */
/* 风控 / 异常                                                          */
/* ------------------------------------------------------------------ */

test('risk control before click -> need_human and no clicks', async () => {
  const { ctx, clicks } = makeHarness({
    pageState: ({ url }) => (/\/groups\/[^/?#]+/.test(pagePath(url))
      ? { ...DEFAULT_PAGE_STATE, alertText: "You're temporarily blocked from joining groups." }
      : { ...DEFAULT_PAGE_STATE }),
  });
  await expectSkillError(execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  }), 'need_human');
  assert.equal(clicks.length, 0);
});

test('login wall -> need_human and no clicks', async () => {
  const { ctx, clicks } = makeHarness({ loginWall: true });
  await expectSkillError(execute({
    params: { groupUrls: [GROUPS[0]], dryRun: false },
    ctx,
  }), 'need_human');
  assert.equal(clicks.length, 0);
});

test('click dispatch failure -> need_human with partial result, no retry', async () => {
  const { ctx, clicks } = makeHarness({ throwOnClick: true });
  await assert.rejects(
    execute({ params: { groupUrls: [GROUPS[0]], dryRun: false }, ctx }),
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.ok(error.result, 'need_human must carry a partial result');
      assert.equal(error.result.groups[0].statusReason, 'join_unconfirmed');
      assert.equal(error.result.actions.length, 1);
      return true;
    },
  );
  assert.equal(clicks.length, 1);
});

/* ------------------------------------------------------------------ */
/* 可信配额状态持久化                                                     */
/* ------------------------------------------------------------------ */

test('persisted quota state caps the second run against the same artifactDir', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-join-state-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  try {
    const first = await execute({
      params: {
        groupUrls: [GROUPS[0]],
        dryRun: false,
        artifactDir,
        dailyQuota: { joinGroup: 1 },
        hourlyQuota: { joinGroup: 3 },
      },
      ctx: makeHarness({ outcome: 'joined' }).ctx,
    });
    assert.equal(first.counts.joined, 1);
    assert.equal(first.quota.joinGroup.dailyUsed, 1);
    assert.equal(first.quotaScope, 'server');

    const secondHarness = makeHarness({ outcome: 'joined' });
    const second = await execute({
      params: {
        groupUrls: [GROUPS[1]],
        dryRun: false,
        artifactDir,
        dailyQuota: { joinGroup: 1 },
        hourlyQuota: { joinGroup: 3 },
      },
      ctx: secondHarness.ctx,
    });
    assert.equal(secondHarness.clicks.length, 0);
    assert.ok(second.groups.some((g) => g.statusReason === 'quota_exceeded'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('dryRun preview usage is not persisted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-join-dry-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const stateFile = path.join(dir, 'artifacts', 'state', `${SKILL_ID}.facebook-main.state.json`);
  try {
    const result = await execute({
      params: { groupUrls: [GROUPS[0]], artifactDir },
      ctx: makeHarness().ctx,
    });
    assert.equal(result.planned.length, 1);
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(saved.days[today].joinGroup, 0, 'dryRun preview must not be persisted');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('profile-dir failure releases the trusted-state lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-join-lock-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const lockFile = path.join(dir, 'artifacts', 'state', `${SKILL_ID}.facebook-main.state.lock`);
  try {
    const ctx = makeHarness({
      sdk: { ensureProfileDir: () => { throw new Error('no profile'); } },
    }).ctx;
    await assert.rejects(
      execute({ params: { groupUrls: [GROUPS[0]], dryRun: false, artifactDir }, ctx }),
      (error) => error.code === 'browser_launch_failed',
    );
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('statePath is rejected', async () => {
  // normalizeParams is covered in params.test; keep the end-to-end guard here.
  await expectSkillError(
    execute({
      params: { groupUrls: [GROUPS[0]], statePath: '/tmp/x.json' },
      ctx: makeHarness().ctx,
    }),
    'invalid_params',
  );
});
