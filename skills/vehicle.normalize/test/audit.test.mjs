// Independent audit tests for vehicle.normalize: manifest contract, static safety,
// and behaviours that were only implied by the README/manifest but not asserted.
//
// No production code is touched here.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { execute } from '../src/skill.mjs';
import {
  InputError,
  canonicalMileage,
  normalizeParams,
  normalizeVehicle,
  parseAmount,
  parseMileage,
  parseYear,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const SKILL_ID = 'vehicle.normalize';
const EXPECTED_SIDE_EFFECTS = false;

class SkillError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
  }
}
class AbortError extends Error {}

function makeCtx() {
  return {
    signal: new AbortController().signal,
    log: () => {},
    progress: () => {},
    sdk: { SkillError, AbortError },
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
  return all
    .filter((rel) => rel === 'icon.svg' || rel.startsWith('src/'))
    .sort();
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
  assert.equal(path.basename(SKILL_DIR), manifest.id, 'id must equal directory name');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.name && manifest.name.length > 0);
  assert.ok(manifest.summary && [...manifest.summary].length <= 140);
  assert.ok(manifest.category && manifest.category.length > 0);
  assert.equal(manifest.executor, 'sidecar');
  assert.equal(manifest.entry, 'src/skill.mjs');
  assert.equal(manifest.sideEffects, EXPECTED_SIDE_EFFECTS);
  assert.equal(manifest.category, 'transform');
  assert.ok(manifest.requires.runtimes.includes('node'));
  assert.ok(Array.isArray(manifest.requires.tools));
  assert.ok(manifest.timeout.defaultMs <= manifest.timeout.maxMs);
  assert.equal(manifest.install.source, 'market');
  assert.ok(manifest.icon.endsWith('.svg'));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.icon)));
  assert.ok(await stat(path.join(SKILL_DIR, manifest.entry)));

  const expectedFiles = packageFiles(await walk(SKILL_DIR));
  assert.deepEqual(manifest.files, expectedFiles, 'files must exactly match icon.svg + src/**');

  const names = manifest.params.map((param) => param.name);
  assert.equal(new Set(names).size, names.length, 'params names must be unique');
  for (const param of manifest.params) {
    assert.match(param.name, /^[a-z][A-Za-z0-9]*$/, `bad param name ${param.name}`);
    assert.ok(typeof param.type === 'string' && param.type.length > 0);
    if (param.required !== undefined) assert.equal(typeof param.required, 'boolean');
  }
  assert.ok(manifest.outputs.length > 0);
  for (const output of manifest.outputs) {
    assert.ok(typeof output.name === 'string' && output.name.length > 0);
    assert.ok(typeof output.type === 'string' && output.type.length > 0);
  }
});

test('manifest: entry module exports id/version/execute matching manifest', async () => {
  const manifest = await loadManifest();
  const mod = await import(pathToFileURL(path.join(SKILL_DIR, manifest.entry)).href);
  assert.equal(mod.id, manifest.id);
  assert.equal(mod.version, manifest.version);
  assert.equal(typeof mod.execute, 'function');
});

test('static safety: no eval/new Function, no credential logging, no cookie reads', async () => {
  const files = await walk(path.join(SKILL_DIR, 'src'));
  for (const rel of files) {
    const source = await readFile(path.join(SKILL_DIR, 'src', rel), 'utf8');
    assert.doesNotMatch(source, /\beval\s*\(|new\s+Function/, `${rel} uses dynamic code`);
    assert.doesNotMatch(source, /document\.cookie/i, `${rel} reads cookies`);
    assert.doesNotMatch(source, /log\([^)]*(?:password|cookie|token|secret)/i, `${rel} logs a credential`);
  }
});

/* ------------------------------------------------------------------ */
/* output shape                                                         */
/* ------------------------------------------------------------------ */

test('result shape matches manifest top-level outputs', async () => {
  const manifest = await loadManifest();
  const expected = [...new Set(manifest.outputs.map((output) => output.name.split('.')[0]))].sort();
  const result = await execute({
    params: { brand: 'Toyota', model: 'Corolla', year: 2021, price: 'USD 1,000' },
    ctx: makeCtx(),
  });
  assert.deepEqual(Object.keys(result).sort(), expected);
  assert.equal(result.ok, true);
  assert.ok(Array.isArray(result.warnings));
  assert.ok(Array.isArray(result.missing));
});

/* ------------------------------------------------------------------ */
/* behaviour gaps                                                       */
/* ------------------------------------------------------------------ */

test('zero price and zero mileage are real values, not "missing"', () => {
  const result = normalizeVehicle({ brand: 'Toyota', price: 0, mileage: 0 });
  assert.equal(result.vehicle.price.amount, 0);
  assert.equal(result.vehicle.price.text, 'USD 0.00');
  assert.equal(result.vehicle.mileage.km, 0);
  assert.equal(result.vehicle.mileage.miles, 0);
  assert.equal(result.missing.includes('price'), false);
  assert.equal(result.missing.includes('mileage'), false);
  assert.ok(result.warnings.some((warning) => warning.code === 'currency_assumed'));
});

test('10k-mile Chinese unit parses to miles', () => {
  assert.deepEqual(parseMileage('4.5万英里'), { value: 45000, unit: 'mi' });
  assert.deepEqual(parseMileage('1.2万英里'), { value: 12000, unit: 'mi' });
});

test('VIN is uppercased and de-spaced; invalid VIN kept with a warning', () => {
  const good = normalizeVehicle({ vin: ' lvg be40k8 mg123456 ' });
  assert.equal(good.vehicle.vin, 'LVGBE40K8MG123456');
  assert.equal(good.warnings.some((warning) => warning.code === 'vin_not_17_chars'), false);

  const bad = normalizeVehicle({ vin: 'TOOSHORT' });
  assert.equal(bad.vehicle.vin, 'TOOSHORT');
  assert.ok(bad.warnings.some((warning) => warning.code === 'vin_not_17_chars'));
});

test('currency mismatch is reported and the explicit currency wins', () => {
  const result = normalizeVehicle({ brand: 'Toyota', price: '₦ 5,000,000', currency: 'USD' });
  assert.equal(result.vehicle.price.currency, 'USD');
  const warning = result.warnings.find((item) => item.code === 'currency_mismatch');
  assert.ok(warning);
  assert.match(warning.message, /NGN/);
});

test('malformed exchangeRates is ignored with an explicit warning', () => {
  const result = normalizeVehicle(
    { brand: 'Toyota', price: 'USD 1,000' },
    { targetCurrency: 'NGN', exchangeRates: ['not', 'a', 'table'] },
  );
  assert.equal(result.conversions.price, null);
  assert.ok(result.warnings.some((warning) => warning.code === 'missing_exchange_rate'));
});

test('exchangeRates without a base defaults to USD', () => {
  const result = normalizeVehicle(
    { brand: 'Toyota', price: 'USD 1,000' },
    { targetCurrency: 'NGN', exchangeRates: { rates: { NGN: 1600 } } },
  );
  assert.equal(result.conversions.price.from, 'USD');
  assert.equal(result.conversions.price.rate, 1600);
  assert.equal(result.conversions.price.amount, 1_600_000);
});

test('enum aliases with a trailing word are accepted', () => {
  const result = normalizeVehicle({ brand: 'Toyota', transmission: 'Automatic Transmission' });
  assert.equal(result.vehicle.transmission, 'automatic');
  assert.equal(result.warnings.some((warning) => warning.code === 'unknown_transmission'), false);
});

test('invalid targetMileageUnit is a warning, not silent', () => {
  const result = normalizeVehicle(
    { brand: 'Toyota', mileage: '100 km' },
    { targetMileageUnit: 'furlong' },
  );
  assert.ok(result.warnings.some((warning) => warning.code === 'invalid_mileage_unit'));
  assert.equal(result.conversions.mileage, null);
});

test('parseAmount rejects non-numeric shapes explicitly', () => {
  for (const value of [null, undefined, {}, [], true]) {
    assert.throws(() => parseAmount(value), (error) => {
      assert.ok(error instanceof InputError);
      assert.equal(error.code, 'invalid_params');
      return true;
    });
  }
});

test('parseYear and canonicalMileage remain deterministic for repeated calls', () => {
  assert.equal(parseYear('2021'), parseYear('2021'));
  const first = canonicalMileage({ value: 71440, unit: 'km' });
  const second = canonicalMileage({ value: 71440, unit: 'km' });
  assert.deepEqual(first, second);
});

test('execute maps invalid input to ctx.sdk.SkillError', async () => {
  await assert.rejects(
    execute({ params: null, ctx: makeCtx() }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
  await assert.rejects(
    execute({ params: { foo: 'bar' }, ctx: makeCtx() }),
    (error) => error instanceof SkillError && error.code === 'invalid_params',
  );
});

test('normalizeParams keeps exchange options separate from vehicle fields', () => {
  const options = normalizeParams({
    brand: 'Toyota',
    exchangeRates: { base: 'USD', rates: { USD: 1, NGN: 1600 } },
  });
  assert.equal(options.vehicle.brand, 'Toyota');
  assert.equal(options.exchangeRates.base, 'USD');
  assert.equal(options.vehicle.exchangeRates.base, 'USD');
});
