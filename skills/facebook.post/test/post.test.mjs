// Fixture + mock-adapter coverage for facebook.post.
//
// Covers the behaviours the server depends on:
//   - dryRun=true performs no write calls and consumes no quota
//   - daily quota blocks before any submit
//   - risk-control stops the run with need_human and no further targets
//   - per-target receipts / partial results when one target fails
//   - same VIN/content + target dedup
//   - Page enumeration failure is partial, never success
//   - click-but-unconfirmed becomes post_unknown + need_human, no retry
//   - random interval between actual submissions
//   - logs never contain credentials

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  POST_DAILY_QUOTA,
  contentKey,
  dayKey,
  emptyState,
  filterPageCandidates,
  matchRiskControl,
  mergeStates,
  normalizeParams,
  normalizeState,
  parseTarget,
  parseTargets,
  saysNoPages,
  looksLikeEmptyPagesPage,
} from '../src/params.mjs';
import { runPostWorkflow } from '../src/engine.mjs';
import { execute, id, safeImagePath, version } from '../src/skill.mjs';
import { lockState } from '../src/state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const FIXTURE_PATH = path.join(HERE, 'fixtures', 'targets.json');
const TEXT = 'Toyota Camry 2020 for sale, price N8,500,000';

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

function makeAdapter({ enumeration, publish } = {}) {
  const calls = { enumerate: [], publish: [], sleeps: [], writes: 0 };
  const adapter = {
    async enumerateTargets(args) {
      calls.enumerate.push(args);
      if (enumeration instanceof Error) throw enumeration;
      return enumeration;
    },
    async publishTarget(args) {
      calls.publish.push(args);
      if (!args.dryRun) calls.writes += 1;
      if (publish) return publish(args);
      return args.dryRun
        ? { status: 'dry_run' }
        : { status: 'posted', url: `https://www.facebook.com/${args.target.target}/posts/1` };
    },
    async sleep(ms) {
      calls.sleeps.push(ms);
    },
  };
  return { adapter, calls };
}

async function fixtureEnumeration() {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
}

function run(options, adapter, ctx) {
  return runPostWorkflow({ options, ctx, adapter, random: () => 0.5 });
}

function options(overrides = {}) {
  return normalizeParams({ text: TEXT, ...overrides });
}

/* ------------------------------------------------------------------ */
/* params                                                              */
/* ------------------------------------------------------------------ */

test('identity: id and version match the package', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(id, 'facebook.post');
  assert.equal(version, manifest.version);
});

test('parseTarget: personal / all_pages / all / page:<id>', () => {
  assert.deepEqual(parseTarget('personal'), { kind: 'personal', target: 'personal', pageId: null });
  assert.deepEqual(parseTarget('all'), { kind: 'all', target: 'all', pageId: null });
  assert.deepEqual(parseTarget('all_pages'), { kind: 'all_pages', target: 'all_pages', pageId: null });
  assert.deepEqual(parseTarget('page:12345'), { kind: 'page', target: 'page:12345', pageId: '12345' });
  // 新版 FB 只能用显示名切换身份，名字里可能有空格。
  assert.deepEqual(parseTarget('page:Sinoautocars'), {
    kind: 'page', target: 'page:Sinoautocars', pageId: 'Sinoautocars',
  });
  assert.deepEqual(parseTarget('page:China Used Car'), {
    kind: 'page', target: 'page:China Used Car', pageId: 'China Used Car',
  });
  assert.throws(() => parseTarget('group:1'), (error) => error.code === 'invalid_params');
  assert.throws(() => parseTarget('page:me'), (error) => error.code === 'invalid_params');
  assert.throws(() => parseTarget('page:.'), (error) => error.code === 'invalid_params');
  assert.throws(() => parseTarget('page:..'), (error) => error.code === 'invalid_params');
  assert.throws(() => parseTarget('page:...'), (error) => error.code === 'invalid_params');
  assert.throws(() => parseTarget('page:a/b'), (error) => error.code === 'invalid_params');
});

test('safeImagePath: basename + containment + image extension', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-post-img-'));
  try {
    await writeFile(path.join(dir, 'ok.jpg'), 'x');
    await writeFile(path.join(dir, 'noext'), 'x');
    await symlink(path.join(dir, 'ok.jpg'), path.join(dir, 'link.jpg'));
    const ok = await safeImagePath(dir, 'ok.jpg');
    assert.equal(ok, path.join(await realpath(dir), 'ok.jpg'));
    await assert.rejects(() => safeImagePath(dir, '../ok.jpg'));
    await assert.rejects(() => safeImagePath(dir, '/etc/passwd'));
    await assert.rejects(() => safeImagePath(dir, 'noext'));
    await assert.rejects(() => safeImagePath(dir, 'link.jpg'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('state cannot be reset: persisted counters win over caller state', () => {
  const persisted = emptyState();
  persisted.days[dayKey()].posts = POST_DAILY_QUOTA;
  const caller = emptyState(); // caller tries to reset to 0
  const merged = mergeStates(persisted, caller);
  assert.equal(merged.days[dayKey()].posts, POST_DAILY_QUOTA);
});

test('statePath is rejected for facebook.post', () => {
  assert.throws(
    () => options({ statePath: '/tmp/anywhere.json' }),
    (error) => error.code === 'invalid_params',
  );
});

test('dryRun browser code never uploads image bytes to Facebook', async () => {
  const source = await readFile(path.join(SKILL_DIR, 'src', 'browser.mjs'), 'utf8');
  assert.match(source, /imagePaths\.length > 0 && !dryRun/);
});

test('parseTargets: defaults to personal, all expands, duplicates removed', () => {
  assert.deepEqual(parseTargets({}).selectors, ['personal']);
  const all = parseTargets({ target: 'all' });
  assert.equal(all.includePersonal, true);
  assert.equal(all.includeAllPages, true);
  const pages = parseTargets({ targets: ['page:1', 'page:1', 'all_pages', 'personal'] });
  assert.equal(pages.includePersonal, true);
  assert.equal(pages.includeAllPages, true);
  assert.deepEqual(pages.directPages, [{ target: 'page:1', pageId: '1' }]);
});

test('normalizeParams: dryRun defaults true; quota is hard-capped at 100/day', () => {
  const normalized = options();
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.dailyQuota, POST_DAILY_QUOTA);
  assert.equal(options({ dailyQuota: 1 }).dailyQuota, 1);
  assert.equal(options({ dailyQuota: 100 }).dailyQuota, 100);
  assert.throws(() => options({ dailyQuota: POST_DAILY_QUOTA + 1 }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ dailyQuota: 0 }), (error) => error.code === 'invalid_params');
  assert.equal(options({ dryRun: false }).dryRun, false);
  assert.throws(() => options({ dryRun: 'false' }), (error) => error.code === 'invalid_params');
});

test('normalizeParams: text/images/vin/sourceUrl validation', () => {
  assert.throws(() => options({ text: '   ' }), (error) => error.code === 'invalid_params');
  assert.throws(() => options({ text: 'a'.repeat(63207) }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => options({ images: ['http://cdn.example.com/a.jpg'] }),
    (error) => error.code === 'url_not_allowed',
  );
  const eleven = Array.from({ length: 11 }, (_, index) => `https://cdn.example.com/${index}.jpg`);
  assert.throws(() => options({ images: eleven }), (error) => error.code === 'invalid_params');
  assert.equal(options({ vin: ' lvg123 ' }).vin, 'LVG123');
});

test('normalizeParams: interval bounds and state normalization', () => {
  assert.throws(
    () => options({ intervalMinMs: 200, intervalMaxMs: 100 }),
    (error) => error.code === 'invalid_params',
  );
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
  const normalized = options({
    state: {
      days: {
        [dayKey()]: { posts: 2, likes: 0 },
        '2000-01-01': { posts: 9, likes: 9 },
      },
      posted: { 'vin:OLD': { personal: { url: 'x', at: old } } },
      lastPostAt: old,
    },
  });
  assert.equal(normalized.state.days[dayKey()].posts, 2);
  assert.equal(normalized.state.days['2000-01-01'], undefined);
  assert.equal(normalized.state.posted['vin:OLD'], undefined);
  assert.equal(normalized.state.lastPostAt, old);
});

test('contentKey: VIN wins; otherwise text+images hash is stable', () => {
  assert.equal(contentKey({ vin: 'lvg123', text: 'a' }), 'vin:LVG123');
  const first = contentKey({ text: 'a', imageUrls: ['https://x/a.jpg'] });
  const second = contentKey({ text: 'a', imageUrls: ['https://x/a.jpg'] });
  const other = contentKey({ text: 'a', imageUrls: ['https://x/b.jpg'] });
  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.match(first, /^content:[0-9a-f]{32}$/);
});

test('filterPageCandidates: keeps Pages, drops navigation and duplicates', async () => {
  const fixture = await fixtureEnumeration();
  const candidates = [
    ...fixture.pages.items.map((item) => ({ href: item.url, text: item.name })),
    { href: '/pages/?category=your_pages', text: 'Pages' },
    { href: '/me', text: 'Me' },
    { href: '/groups/1', text: 'Group' },
    { href: '/sinoautocarsabuja', text: 'Duplicate' },
    { href: '/pages/Sino-Auto-Port/100000000003', text: 'Sino Auto Port' },
    // FB 2026 pages list: pages are /profile.php?id=<pageId>; the avatar anchor
    // wins the dedupe, so its「的头像」suffix must be stripped.
    { href: '/profile.php?id=61596043388599&__tn__=%3C', text: 'Sinoautocars的头像' },
    { href: '/profile.php?id=61596184412582', text: 'China Used Car' },
    // The signed-in personal profile must never be treated as a Page.
    { href: '/profile.php?id=61596117785333', text: '刘红' },
    // Per-page action buttons also carry a page id but are not pages.
    { href: '/1425221264003936/?ref=pages_create_post', text: '创建帖子' },
    { href: 'https://evil.com/page', text: 'Evil' },
  ];
  const pages = filterPageCandidates(candidates, undefined, {
    excludePageIds: ['61596117785333'],
  });
  assert.deepEqual(pages.map((item) => item.target), [
    'page:100000000002',
    'page:sinoautocarsabuja',
    'page:100000000003',
    'page:61596043388599',
    'page:61596184412582',
  ]);
  assert.equal(pages[1].name, 'Sino Auto Cars Abuja');
  assert.equal(pages[3].name, 'Sinoautocars');
  assert.equal(pages[4].name, 'China Used Car');
});

test('pages empty state: detects explicit copy and new Pages you manage layout', () => {
  assert.equal(saysNoPages('You don\'t have any pages'), true);
  assert.equal(saysNoPages('You manage 0 Pages'), true);
  assert.equal(saysNoPages('Pages you manage\nCreate Page\nMeta Business Suite'), false);
  assert.equal(
    looksLikeEmptyPagesPage('Pages\nCreate Page\nMeta Business Suite\nPages you manage'),
    true,
  );
  assert.equal(
    looksLikeEmptyPagesPage('Pages you manage\nCreate Page\nLoading...'),
    false,
  );
  assert.equal(looksLikeEmptyPagesPage('Pages you manage'), false);
});

test('matchRiskControl: detects limit/checkpoint/captcha text', () => {
  assert.ok(matchRiskControl("You're temporarily restricted from posting."));
  assert.ok(matchRiskControl('Security check required'));
  assert.ok(matchRiskControl('请输入验证码'));
  assert.ok(matchRiskControl('We limit how often you can post'));
  assert.equal(matchRiskControl('Write something...'), null);
});

/* ------------------------------------------------------------------ */
/* engine                                                              */
/* ------------------------------------------------------------------ */

test('dryRun: enumerates all targets, performs no write calls, consumes no quota', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({ enumeration: await fixtureEnumeration() });
  const result = await run(options({ target: 'all', dryRun: true }), adapter, ctx);

  assert.equal(result.status, 'dry_run');
  assert.equal(result.targets.length, 3);
  assert.ok(result.targets.every((receipt) => receipt.status === 'dry_run'));
  assert.equal(calls.writes, 0);
  assert.equal(calls.publish.length, 3);
  assert.ok(calls.publish.every((call) => call.dryRun === true));
  assert.equal(result.state.days[dayKey()].posts, 0);
  assert.equal(result.quota.usedToday, 0);
  for (const action of result.actions) {
    assert.ok(
      ['observed', 'planned', 'done', 'failed', 'skipped'].includes(action.status),
      `ledger status must be server-compatible: ${action.status}`,
    );
    assert.deepEqual(Object.keys(action).sort(), ['action', 'at', 'scope', 'status', 'target', 'url']);
  }
});

test('quota: a full day blocks all writes and returns partial, not success', async () => {
  const { ctx } = makeCtx();
  const state = emptyState();
  state.days[dayKey()].posts = POST_DAILY_QUOTA;
  const { adapter, calls } = makeAdapter({ enumeration: await fixtureEnumeration() });
  const result = await run(options({ target: 'personal', dryRun: false, state }), adapter, ctx);

  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'quota_exceeded');
  assert.equal(result.targets[0].status, 'skipped');
  assert.equal(result.targets[0].errorCode, 'quota_exceeded');
  assert.equal(calls.writes, 0);
  assert.equal(calls.publish.length, 0);
  assert.equal(result.state.days[dayKey()].posts, POST_DAILY_QUOTA);
});

test('risk-control: raises need_human, records a blocked receipt and stops remaining targets', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({
    enumeration: await fixtureEnumeration(),
    publish: async () => ({ status: 'rate_limited', errorCode: 'rate_limited', message: 'You are posting too fast' }),
  });

  await assert.rejects(
    run(options({ target: 'all', dryRun: false }), adapter, ctx),
    (error) => {
      assert.ok(error instanceof FakeSkillError);
      assert.equal(error.code, 'need_human');
      assert.equal(error.result.status, 'need_human');
      assert.equal(error.result.targets[0].target, 'personal');
      assert.equal(error.result.targets[0].status, 'blocked');
      assert.equal(error.result.needHuman, true);
      return true;
    },
  );
  assert.equal(calls.publish.length, 1, 'must stop before the next target');
});

test('per-target partial: one failed target does not hide the successful ones', async () => {
  const { ctx } = makeCtx();
  let index = 0;
  const { adapter, calls } = makeAdapter({
    enumeration: await fixtureEnumeration(),
    publish: async (args) => {
      index += 1;
      if (index === 2) {
        return { status: 'failed', errorCode: 'post_failed', message: 'composer missing' };
      }
      return { status: 'posted', url: `https://www.facebook.com/${args.target.target}/posts/${index}` };
    },
  });
  const result = await run(options({ target: 'all', dryRun: false }), adapter, ctx);

  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'post_failed');
  assert.deepEqual(result.targets.map((receipt) => receipt.status), ['posted', 'failed', 'posted']);
  assert.equal(calls.publish.length, 3);
  assert.equal(result.posts.length, 2);
  assert.equal(result.state.days[dayKey()].posts, 2);
});

test('dedup: same VIN/content on the same target is skipped without a write', async () => {
  const { ctx } = makeCtx();
  const key = contentKey({ vin: 'LVG123' });
  const state = emptyState();
  state.posted[key] = {
    personal: { url: 'https://www.facebook.com/posts/old', at: new Date().toISOString(), unknown: false },
  };
  const { adapter, calls } = makeAdapter({ enumeration: await fixtureEnumeration() });
  const result = await run(
    options({ target: 'personal', dryRun: false, vin: 'LVG123', state }),
    adapter,
    ctx,
  );

  assert.equal(result.status, 'ok');
  assert.equal(result.targets[0].status, 'skipped');
  assert.equal(result.targets[0].errorCode, 'duplicate');
  assert.equal(calls.writes, 0);
  assert.equal(calls.publish.length, 0);
});

test('page enumeration failure: partial result, never success', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({
    enumeration: {
      personal: { status: 'ok', url: 'https://www.facebook.com/profile.php?id=1' },
      pages: { status: 'failed', errorCode: 'pages_enumeration_failed' },
    },
  });

  const result = await run(options({ target: 'all_pages', dryRun: false }), adapter, ctx);
  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'pages_enumeration_failed');
  assert.equal(result.enumeration.pages.status, 'failed');
  assert.equal(result.targets.length, 0);
  assert.equal(calls.publish.length, 0);
});

test('no managed pages with target=all: ignore pages, post only personal, status ok', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({
    enumeration: {
      personal: { status: 'ok', url: 'https://www.facebook.com/me', name: 'Me' },
      pages: { status: 'empty', items: [], errorCode: null },
    },
  });
  const result = await run(options({ target: 'all', dryRun: false }), adapter, ctx);

  assert.equal(result.status, 'ok');
  assert.equal(result.errorCode, null);
  assert.equal(result.enumeration.pages.status, 'empty');
  assert.deepEqual(result.targets.map((receipt) => [receipt.target, receipt.status]), [
    ['personal', 'posted'],
  ]);
  assert.deepEqual(calls.publish.map((call) => call.target.target), ['personal']);
});

test('no managed pages with target=all_pages: empty result without personal fallback', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({
    enumeration: {
      personal: { status: 'not_requested' },
      pages: { status: 'empty', items: [], errorCode: null },
    },
  });
  const result = await run(options({ target: 'all_pages', dryRun: false }), adapter, ctx);

  assert.equal(result.status, 'empty');
  assert.equal(result.emptyReason, 'no_targets');
  assert.equal(result.errorCode, 'no_targets');
  assert.equal(calls.publish.length, 0);
});

test('page enumeration failure with target=all: personal still posts, overall partial', async () => {
  const { ctx } = makeCtx();
  const { adapter } = makeAdapter({
    enumeration: {
      personal: { status: 'ok', url: 'https://www.facebook.com/me', name: 'Me' },
      pages: { status: 'failed', errorCode: 'pages_enumeration_failed' },
    },
  });
  const result = await run(options({ target: 'all', dryRun: false }), adapter, ctx);

  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'pages_enumeration_failed');
  assert.deepEqual(result.targets.map((receipt) => [receipt.target, receipt.status]), [
    ['personal', 'posted'],
  ]);
  assert.equal(result.enumeration.pages.status, 'failed');
});

test('post_unknown: raises need_human with the receipt, reserves quota and never retries', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({
    enumeration: await fixtureEnumeration(),
    publish: async () => ({ status: 'post_unknown', errorCode: 'post_unknown' }),
  });

  await assert.rejects(
    run(options({ target: 'all', dryRun: false }), adapter, ctx),
    (error) => {
      assert.equal(error.code, 'need_human');
      assert.equal(error.result.targets[0].status, 'post_unknown');
      assert.equal(error.result.errorCode, 'post_unknown');
      assert.equal(error.state.days[dayKey()].posts, 1);
      return true;
    },
  );
  assert.equal(calls.publish.length, 1, 'must not retry the side effect');
});

test('random interval: waits between actual submissions only (10s floor)', async () => {
  const { ctx } = makeCtx();
  const { adapter, calls } = makeAdapter({ enumeration: await fixtureEnumeration() });
  const result = await run(
    options({
      target: 'all',
      dryRun: false,
      intervalMinMs: 1000,
      intervalMaxMs: 1000,
    }),
    adapter,
    ctx,
  );

  assert.equal(result.status, 'ok');
  assert.equal(result.targets.filter((receipt) => receipt.status === 'posted').length, 3);
  // Even a caller-supplied 1s interval is clamped to the 10s write floor.
  assert.deepEqual(calls.sleeps, [10000, 10000]);
});

test('logs never contain password/cookie/token material', async () => {
  const { ctx, logs } = makeCtx();
  const { adapter } = makeAdapter({ enumeration: await fixtureEnumeration() });
  await run(options({ target: 'all', dryRun: true }), adapter, ctx);

  const joined = logs.map((entry) => entry.message).join('\n');
  assert.doesNotMatch(joined, /password|cookie|token|session(id)?/i);

  // Static guard: no write of document.cookie, no credential-named log fields.
  for (const file of await readdir(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', file), 'utf8');
    assert.doesNotMatch(source, /document\.cookie/i, `${file} reads document.cookie`);
    assert.doesNotMatch(
      source,
      /ctx\.log\([^)]*(?:password|cookie|token)/i,
      `${file} logs a credential`,
    );
  }
});

test('profile-dir failure releases the trusted-state lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-post-lock-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const lockFile = path.join(dir, 'artifacts', 'state', 'facebook.post.facebook-main.state.lock');
  try {
    const { ctx } = makeCtx();
    ctx.sdk.ensureProfileDir = () => { throw new Error('no profile'); };
    await assert.rejects(
      execute({ params: { text: TEXT, dryRun: true, artifactDir }, ctx }),
      (error) => error instanceof FakeSkillError && error.code === 'browser_launch_failed',
    );
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('state lock: live PID is never treated as stale; dead PID is reclaimed', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fb-post-lock-stale-'));
  const stateDir = path.join(dir, 'artifacts', 'state');
  const fileName = 'facebook.post.facebook-main.state.json';
  const lockFile = path.join(stateDir, `${fileName}.lock`);
  try {
    await mkdir(stateDir, { recursive: true });

    // Live PID with an ancient mtime must NOT be deleted.
    await writeFile(lockFile, String(process.pid));
    const old = new Date(Date.now() - 6 * 60 * 60 * 1000);
    await utimes(lockFile, old, old);
    await assert.rejects(
      lockState(stateDir, fileName, { timeoutMs: 300 }),
      (error) => error.code === 'state_lock_timeout',
    );

    // Dead PID is reclaimed even if the mtime is recent.
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise((resolve) => child.on('exit', resolve));
    const deadPid = child.pid;
    await writeFile(lockFile, String(deadPid));
    const held = await lockState(stateDir, fileName, { timeoutMs: 2000 });
    await held.release();
    await assert.rejects(readFile(lockFile, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('normalizeState: accepts a plain state object and always has today', () => {
  const state = normalizeState({ days: { [dayKey()]: { posts: 1 } } });
  assert.equal(state.days[dayKey()].posts, 1);
  assert.equal(state.days[dayKey()].likes, 0);
  assert.deepEqual(state.posted, {});
  const empty = normalizeState(null);
  assert.equal(empty.days[dayKey()].posts, 0);
});
