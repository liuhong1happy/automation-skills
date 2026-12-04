// Independent audit tests for facebook.post: manifest contract, static safety,
// statePath persistence, cross-run quota accumulation and state normalisation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  POST_DAILY_QUOTA,
  buildAction,
  buildPostResult,
  dayKey,
  emptyState,
  normalizeParams,
  normalizeState,
} from '../src/params.mjs';
import { runPostWorkflow } from '../src/engine.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'facebook.post';
const EXPECTED_SIDE_EFFECTS = true;
const TEXT = 'Toyota Camry 2020 for sale';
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

function makeAdapter(enumeration = { personal: { status: 'ok', url: 'https://www.facebook.com/me' }, pages: { status: 'not_requested' } }) {
  const calls = { publish: 0, sleeps: [] };
  const adapter = {
    async enumerateTargets() { return enumeration; },
    async publishTarget(args) {
      calls.publish += 1;
      return args.dryRun ? { status: 'dry_run' } : { status: 'posted', url: `https://www.facebook.com/${args.target.target}/posts/1` };
    },
    async sleep(ms) { calls.sleeps.push(ms); },
  };
  return { adapter, calls };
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
      assert.match(match[1], /(?:^|\.)facebook\.com$/i, `${rel} has non-Facebook URL host ${match[1]}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* output shape / ledger                                                */
/* ------------------------------------------------------------------ */

test('canonical result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  assert.deepEqual(Object.keys(buildPostResult()).sort(), expected);
});

test('ledger status normalisation maps to server social_action values', () => {
  assert.equal(buildAction({ action: 'post', status: 'dry_run' }).status, 'planned');
  assert.equal(buildAction({ action: 'post', status: 'posted' }).status, 'done');
  assert.equal(buildAction({ action: 'post', status: 'post_unknown' }).status, 'failed');
  assert.equal(buildAction({ action: 'post', status: 'blocked' }).status, 'failed');
  assert.equal(buildAction({ action: 'post', status: 'skipped' }).status, 'skipped');
  for (const status of ['performed', 'unknown', 'made-up']) {
    assert.ok(ALLOWED_LEDGER_STATUS.includes(buildAction({ action: 'x', status }).status));
  }
});

/* ------------------------------------------------------------------ */
/* statePath persistence                                                */
/* ------------------------------------------------------------------ */

test('statePath is rejected; trusted state under artifactDir persists on failure', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fb-post-state-'));
  const artifactDir = path.join(dir, 'artifacts', 't_task', 'r_run');
  const stateFile = path.join(dir, 'artifacts', 'state', 'facebook.post.facebook-main.state.json');
  try {
    const ctx = makeCtx({
      sdk: {
        ensureProfileDir: () => path.join(dir, 'profile'),
        launchChrome: async () => { throw new Error('no chrome here'); },
      },
    });

    // Task-supplied statePath is no longer accepted at all.
    assert.throws(
      () => normalizeParams({ text: TEXT, statePath: path.join(dir, 'nested', 'state.json') }),
      (error) => error instanceof Error && error.code === 'invalid_params',
    );

    await assert.rejects(
      execute({ params: { text: TEXT, artifactDir }, ctx }),
      (error) => error instanceof SkillError && error.code === 'browser_launch_failed',
    );
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(saved.days[dayKey()].posts, 0, 'trusted state must be persisted in finally');

    // Preload a used quota into trusted state; a later failed run must preserve it.
    const used = new Date().toISOString().slice(0, 10);
    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      days: { [used]: { posts: 2, likes: 0 } },
      hours: {},
      posted: {},
      lastPostAt: null,
    }));
    await assert.rejects(
      execute({ params: { text: TEXT, artifactDir }, ctx }),
      (error) => error.code === 'browser_launch_failed',
    );
    const reloaded = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.equal(reloaded.days[used].posts, 2, 'loaded trusted state must be preserved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG: normalizeState turns an explicit null lastPostAt into the epoch', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  const state = normalizeState({ lastPostAt: null }, now);
  // The default emptyState() writes lastPostAt:null; reading it back must not
  // manufacture a 1970 timestamp.
  assert.equal(state.lastPostAt, null);
});

test('normalizeState keeps the unknown flag and prunes old posts', () => {
  const now = new Date('2026-11-22T12:00:00.000Z');
  const recent = new Date(now.getTime() - 2 * 24 * 3600 * 1000).toISOString();
  const old = new Date(now.getTime() - 60 * 24 * 3600 * 1000).toISOString();
  const state = normalizeState({
    posted: {
      'vin:A': { personal: { url: 'https://www.facebook.com/me/posts/1', at: recent, unknown: true } },
      'vin:B': { personal: { url: 'https://www.facebook.com/me/posts/2', at: old } },
    },
  }, now);
  assert.equal(state.posted['vin:A'].personal.unknown, true);
  assert.equal(state.posted['vin:B'], undefined);
});

/* ------------------------------------------------------------------ */
/* cross-run quota accumulation                                         */
/* ------------------------------------------------------------------ */

test('quota accumulates across runs using the returned state', async () => {
  const ctx = makeCtx();
  const { adapter, calls } = makeAdapter();
  const options = normalizeParams({
    target: 'personal',
    text: TEXT,
    dryRun: false,
    dailyQuota: 1,
  });
  const state = emptyState();
  const first = await runPostWorkflow({
    options: { ...options, state },
    ctx,
    adapter,
    random: () => 0.5,
  });
  assert.equal(first.targets[0].status, 'posted');
  assert.equal(first.state.days[dayKey()].posts, 1);

  // Different text means a different content key; the skip must come from quota,
  // not from the same-content duplicate guard.
  const secondOptions = normalizeParams({
    target: 'personal',
    text: `${TEXT} (second run)`,
    dryRun: false,
    dailyQuota: 1,
  });
  const second = await runPostWorkflow({
    options: { ...secondOptions, state: first.state },
    ctx,
    adapter,
    random: () => 0.5,
  });
  assert.equal(second.status, 'partial');
  assert.equal(second.errorCode, 'quota_exceeded');
  assert.equal(second.targets[0].errorCode, 'quota_exceeded');
  assert.equal(calls.publish, 1, 'second run must not write');
});

/* ------------------------------------------------------------------ */
/* parameter / enumeration gaps                                         */
/* ------------------------------------------------------------------ */

test('parameter validation rejects unsafe or out-of-range values', () => {
  const cases = [
    [{ text: TEXT, images: ['https://u:p@cdn.example.com/a.jpg'] }, 'url_not_allowed'],
    [{ text: TEXT, sourceUrl: 'ftp://example.com/a' }, 'invalid_params'],
    [{ text: TEXT, vin: '   ' }, 'invalid_params'],
    [{ text: TEXT, vin: 'x'.repeat(65) }, 'invalid_params'],
    [{ text: TEXT, accountRef: '' }, 'invalid_params'],
    [{ text: TEXT, accountRef: '!!!' }, 'invalid_params'],
    [{ text: TEXT, maxTargets: 0 }, 'invalid_params'],
    [{ text: TEXT, maxTargets: 51 }, 'invalid_params'],
    [{ text: TEXT, intervalMinMs: 100, intervalMaxMs: 50 }, 'invalid_params'],
    [{ text: TEXT, dailyQuota: POST_DAILY_QUOTA + 1 }, 'invalid_params'],
    [{ text: TEXT, dailyQuota: 0 }, 'invalid_params'],
  ];
  for (const [params, code] of cases) {
    assert.throws(() => normalizeParams(params), (error) => error.code === code, JSON.stringify(params));
  }
  assert.equal(normalizeParams({ text: TEXT }).dailyQuota, POST_DAILY_QUOTA);
});

test('invalid page items are filtered; no usable target yields empty, not success', async () => {
  const ctx = makeCtx();
  const { adapter, calls } = makeAdapter({
    personal: { status: 'not_requested' },
    pages: { status: 'ok', items: [{ target: 'personal' }, { target: 'group:1' }] },
  });
  const result = await runPostWorkflow({
    options: normalizeParams({ target: 'all_pages', text: TEXT, dryRun: false }),
    ctx,
    adapter,
    random: () => 0.5,
  });
  assert.equal(result.status, 'empty');
  assert.equal(result.emptyReason, 'no_targets');
  assert.equal(calls.publish, 0);
});

test('personal enumeration failure alone is partial, not success', async () => {
  const ctx = makeCtx();
  const { adapter, calls } = makeAdapter({
    personal: { status: 'failed', errorCode: 'personal_enumeration_failed' },
    pages: { status: 'not_requested' },
  });
  const result = await runPostWorkflow({
    options: normalizeParams({ target: 'personal', text: TEXT, dryRun: false }),
    ctx,
    adapter,
    random: () => 0.5,
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.errorCode, 'personal_enumeration_failed');
  assert.equal(calls.publish, 0);
});
