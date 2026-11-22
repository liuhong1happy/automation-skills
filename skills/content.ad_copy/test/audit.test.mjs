// Independent audit tests for content.ad_copy: manifest contract, static safety,
// channel/tag hard limits, mixed LLM fallback, and flat-parameter compatibility.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  CHANNEL_LIMITS,
  InputError,
  extractVehicle,
  generateAdCopy,
  normalizeParams,
  truncateBody,
  truncateText,
} from '../src/copy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'content.ad_copy';
const EXPECTED_SIDE_EFFECTS = false;

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}
class AbortError extends Error {}

function makeCtx(overrides = {}) {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
    ...overrides,
  };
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
  for (const param of manifest.params) {
    assert.match(param.name, /^[a-z][A-Za-z0-9]*$/);
    assert.ok(typeof param.type === 'string' && param.type.length > 0);
  }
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
  const result = await execute({ params: { brand: 'Toyota' }, ctx: makeCtx() });
  assert.deepEqual(Object.keys(result).sort(), expected);
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('per-channel tag caps are actually enforced', async () => {
  const extras = Array.from({ length: 60 }, (_, index) => `ExtraTag${index}`);
  const channels = ['facebook', 'instagram', 'tiktok', 'jiji', 'nairaland', 'generic'];
  const result = await generateAdCopy({ brand: 'Toyota', model: 'Corolla', channels, tags: extras });
  const byChannel = Object.fromEntries(result.variants.map((variant) => [variant.channel, variant]));

  assert.ok(byChannel.facebook.tags.length <= CHANNEL_LIMITS.facebook.tags);
  assert.ok(byChannel.instagram.tags.length <= CHANNEL_LIMITS.instagram.tags);
  assert.ok(byChannel.tiktok.tags.length <= CHANNEL_LIMITS.tiktok.tags);
  assert.equal(byChannel.jiji.tags.length, 0);
  assert.equal(byChannel.nairaland.tags.length, 0);

  for (const variant of result.variants) {
    assert.ok(variant.lengths.tags <= variant.limits.tags, variant.channel);
    assert.ok(variant.lengths.tagsText <= variant.limits.tagChars, variant.channel);
    assert.ok(variant.lengths.title <= variant.limits.title, variant.channel);
    assert.ok(variant.lengths.body <= variant.limits.body, variant.channel);
  }
});

test('mixed LLM/template output reports source="mixed"', async () => {
  let call = 0;
  const llm = async () => {
    call += 1;
    if (call === 2) throw new Error('provider down');
    return { title: 'LLM title', body: 'LLM body', tags: ['#llm'] };
  };
  const result = await generateAdCopy(
    { brand: 'Toyota', channels: ['facebook', 'jiji'], useLlm: true },
    { llm },
  );
  assert.equal(result.source, 'mixed');
  assert.deepEqual(result.variants.map((variant) => variant.source), ['llm', 'template']);
  assert.ok(result.warnings.some((warning) => warning.code === 'llm_failed'));
});

test('flat params (no vehicle wrapper) are read', () => {
  const { vehicle, warnings } = extractVehicle({
    brand: 'Honda',
    model: 'Accord',
    year: '2020',
    price: 5000,
    currency: 'USD',
    mileage: 1000,
  });
  assert.equal(vehicle.brand, 'Honda');
  assert.equal(vehicle.year, 2020);
  assert.equal(vehicle.priceText, 'USD 5,000');
  assert.equal(vehicle.mileageText, '1,000 km');
  assert.equal(warnings.some((warning) => warning.code === 'missing_model'), false);
});

test('string price is passed through, object price is formatted', () => {
  const fromString = extractVehicle({ brand: 'Kia', price: 'USD 1,000' });
  assert.equal(fromString.vehicle.priceText, 'USD 1,000');
  const fromObject = extractVehicle({
    brand: 'Kia',
    price: { amount: 1234.5, currency: 'USD' },
  });
  assert.equal(fromObject.vehicle.priceText, 'USD 1,234.50');
});

test('truncateBody stays within the limit even at boundaries', () => {
  for (const limit of [0, 1, 2, 10, 20]) {
    const cut = truncateBody('a b c d e f g h i j', limit);
    assert.ok([...cut.text].length <= limit, `limit ${limit}: ${cut.text}`);
  }
  assert.deepEqual(truncateText('abc', 3), { text: 'abc', truncated: false });
  assert.deepEqual(truncateText('abcd', 3), { text: 'ab…', truncated: true });
});

test('tags must be an array; non-string items are filtered (not thrown)', () => {
  assert.throws(() => normalizeParams({ brand: 'Toyota', tags: 'toyota' }),
    (error) => error instanceof InputError && error.code === 'invalid_params');
  // Current behaviour: invalid items inside an array are silently dropped.
  assert.deepEqual(normalizeParams({ brand: 'Toyota', tags: [1, 'ok', ''] }).tags, ['ok']);
});

test('duplicate channels are deduped before the 8-channel cap', () => {
  const options = normalizeParams({ brand: 'Toyota', channels: new Array(9).fill('facebook') });
  assert.deepEqual(options.channels, ['facebook']);
});

test('execute passes injected ctx.sdk.llm through when useLlm=true', async () => {
  const result = await execute({
    params: { vehicle: { brand: 'Toyota' }, useLlm: true },
    ctx: makeCtx({
      sdk: {
        SkillError,
        AbortError,
        llm: async () => ({ title: 'T', body: 'B', tags: ['#x'] }),
      },
    }),
  });
  assert.equal(result.source, 'llm');
  assert.equal(result.variants[0].title, 'T');
});
