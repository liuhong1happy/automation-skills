// Independent audit tests for lead.normalize: manifest contract, static safety,
// identity priority/fallbacks, duplicate grouping and explicit invalid handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as skill from '../src/skill.mjs';
import {
  MAX_RECORDS,
  normalizeEmail,
  normalizeLeads,
  normalizeParams,
  normalizePhone,
  normalizeSite,
  normalizeUsername,
} from '../src/normalize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'lead.normalize';
const EXPECTED_SIDE_EFFECTS = false;

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}

function makeCtx() {
  return { signal: null, log: () => {}, sdk: { SkillError } };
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
function run(records, extra = {}) {
  return normalizeLeads(normalizeParams({ records, ...extra }));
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
  assert.equal(manifest.category, 'transform');
  assert.equal(manifest.executor, 'sidecar');
  assert.equal(manifest.entry, 'src/skill.mjs');
  assert.equal(manifest.sideEffects, EXPECTED_SIDE_EFFECTS);
  assert.ok(manifest.requires.runtimes.includes('node'));
  assert.ok(manifest.timeout.defaultMs <= manifest.timeout.maxMs);
  assert.equal(manifest.install.source, 'market');
  assert.ok(manifest.icon.endsWith('.svg'));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));
  assert.deepEqual(manifest.files, packageFiles(await walk(SKILL_DIR)));

  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length);
  for (const param of manifest.params) assert.match(param.name, /^[a-z][A-Za-z0-9]*$/);
  assert.ok(manifest.outputs.length > 0);
});

test('manifest: entry module exports id/version/execute matching manifest', async () => {
  const manifest = await loadManifest();
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no dynamic code, credential logging or cookie reads', async () => {
  for (const rel of await walk(path.join(SKILL_DIR, 'src'))) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, `${rel}`);
    assert.doesNotMatch(source, /document\.cookie/i, `${rel}`);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, `${rel}`);
  }
});

/* ------------------------------------------------------------------ */
/* output shape                                                         */
/* ------------------------------------------------------------------ */

test('result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  const result = await skill.execute({ params: { records: [] }, ctx: makeCtx() });
  assert.deepEqual(Object.keys(result).sort(), expected);
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('phone too long/short and email malformed are explicit invalid reasons', () => {
  assert.equal(normalizePhone('+1234567890123456').reason, 'too_long');
  assert.equal(normalizePhone('+12345').reason, 'too_short');
  assert.equal(normalizePhone('abc').reason, 'invalid_characters');
  assert.equal(normalizeEmail('a'.repeat(65) + '@example.com').valid, false);
  assert.equal(normalizeEmail('a@b').reason, 'invalid_format');
  assert.equal(normalizeEmail('a..b@c.com').reason, 'invalid_format');
});

test('nested phone/email/username objects are understood', () => {
  const result = run([{
    site: 'x.com',
    account: 'a',
    phone: { e164: '+2348031234567' },
    email: { normalized: 'buyer@example.com' },
    username: { normalized: 'buyer' },
  }]);
  assert.equal(result.records[0].phone.e164, '+2348031234567');
  assert.equal(result.records[0].email.normalized, 'buyer@example.com');
  assert.equal(result.records[0].username.normalized, 'buyer');
});

test('identity falls back to externalUserId and then source', () => {
  const external = run([{ site: 'x.com', account: 'a', externalUserId: 'ext-1' }]);
  assert.equal(external.records[0].identity.type, 'external_user_id');
  assert.equal(external.records[0].identity.value, 'ext-1');

  const source = run([{ site: 'x.com', account: 'a', source: 'https://x.com/post/1' }]);
  assert.equal(source.records[0].identity.type, 'source');
});

test('identity priority is phone > email > username', () => {
  const result = run([{
    site: 'x.com',
    account: 'a',
    phone: '08031234567',
    email: 'buyer@example.com',
    username: 'buyer',
  }], { defaultCountryCode: '234' });
  assert.equal(result.records[0].identity.type, 'phone');
});

test('multiple duplicate groups are each reported with canonical/duplicate indexes', () => {
  const result = run([
    { site: 'x.com', account: 'a', phone: '+2348030000001', source: 's1' },
    { site: 'x.com', account: 'a', phone: '+2348030000001', source: 's2' },
    { site: 'x.com', account: 'a', phone: '+2348030000002', source: 's3' },
    { site: 'x.com', account: 'a', phone: '+2348030000002', source: 's4' },
  ]);
  assert.equal(result.duplicateGroups.length, 2);
  assert.equal(result.counts.duplicates, 2);
  assert.deepEqual(
    result.duplicateGroups.map((group) => [group.canonicalIndex, group.duplicateIndexes]),
    [[0, [1]], [2, [3]]],
  );
  assert.equal(result.duplicateGroups[0].count, 2);
});

test('site normalization strips credentials, port, www and path', () => {
  assert.equal(normalizeSite('https://u:p@www.Facebook.com:8080/groups/1'), 'facebook.com');
});

test('username derivation from a profile URL is stable', () => {
  assert.equal(normalizeUsername('', 'https://facebook.com/ada.cars/').normalized, 'ada.cars');
  assert.equal(normalizeUsername(' @Ada_Cars ').normalized, 'ada_cars');
});

test('normalizeParams rejects bad country codes and record counts', () => {
  assert.throws(() => normalizeParams({ records: [], defaultCountryCode: '1234' }),
    (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ records: new Array(MAX_RECORDS + 1).fill({}) }),
    (error) => error.code === 'invalid_params');
});

test('invalid records are retained with reasons and counted', () => {
  const result = run([
    { site: 'x.com', account: 'a', phone: '123' },
    { site: 'x.com', account: 'a', email: 'not-an-email' },
    { site: 'x.com', account: 'a' },
  ], { defaultCountryCode: '234' });
  assert.equal(result.records.length, 3);
  assert.equal(result.counts.invalid, 3);
  assert.ok(result.invalidReasons.phone_too_short >= 1);
  assert.ok(result.invalidReasons.email_invalid_format >= 1);
  assert.ok(result.invalidReasons.missing_identity >= 1);
});

test('execute maps bad params to SkillError and returns zero counts for empty input', async () => {
  await assert.rejects(
    skill.execute({ params: { records: 'x' }, ctx: makeCtx() }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
  const result = await skill.execute({ params: { records: [] }, ctx: makeCtx() });
  assert.equal(result.counts.total, 0);
  assert.deepEqual(result.leads, []);
});
