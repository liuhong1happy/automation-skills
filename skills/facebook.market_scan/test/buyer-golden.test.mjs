import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildTermSets, classifyPostText } from '../src/terms.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');
const FIXTURE = path.join(HERE, 'fixtures', 'buyer-golden.json');

async function loadTerms() {
  const [vehicle, buyer] = await Promise.all([
    readFile(path.join(DATA, 'vehicle_terms.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'buyer_terms.json'), 'utf8').then(JSON.parse),
  ]);
  return buildTermSets(vehicle, buyer);
}

async function loadGolden() {
  const doc = await readFile(FIXTURE, 'utf8').then(JSON.parse);
  return Array.isArray(doc.samples) ? doc.samples : [];
}

test('buyer golden: fixture shape and coverage', async () => {
  const samples = await loadGolden();
  assert.ok(samples.length >= 40, `expected at least 40 samples, got ${samples.length}`);

  const ids = new Set();
  for (const sample of samples) {
    assert.equal(typeof sample.id, 'string', JSON.stringify(sample));
    assert.ok(sample.id.trim(), 'sample id must not be empty');
    assert.equal(typeof sample.text, 'string', sample.id);
    assert.ok(sample.text.trim(), `${sample.id} text must not be empty`);
    assert.ok(
      ['sell', 'buy_intent', 'procure_intent', 'ignore'].includes(sample.expectedKind),
      `${sample.id} has invalid expectedKind ${sample.expectedKind}`,
    );
    assert.ok(!ids.has(sample.id), `duplicate sample id ${sample.id}`);
    ids.add(sample.id);
  }

  const languages = new Set(samples.map((sample) => sample.lang));
  for (const lang of ['fr', 'pt', 'ar', 'sw', 'vi']) {
    assert.ok(languages.has(lang), `golden set missing ${lang} samples`);
  }
  const nonEnglish = samples.filter((sample) => sample.lang !== 'en');
  assert.ok(nonEnglish.length >= 8, `expected at least 8 non-English samples, got ${nonEnglish.length}`);

  // 关键回归样本必须存在：找车帖不能被 for sale/问号带偏。
  for (const id of [
    'ng-buy-sienna-send-what-you-have',
    'ng-buy-urgent-rav4-ibadan',
    'ng-buy-anybody-with-rav4',
    'ng-buy-who-has-rav4-for-sale',
    'ng-buy-i-dey-find-rav4',
    'ng-sell-urgent-funds-needed',
  ]) {
    assert.ok(ids.has(id), `missing required sample ${id}`);
  }
});

test('buyer golden: every sample classifies as labelled', async () => {
  const [terms, samples] = await Promise.all([loadTerms(), loadGolden()]);
  for (const sample of samples) {
    const result = classifyPostText(sample.text, terms);
    assert.equal(result.kind, sample.expectedKind, `${sample.id} (${sample.lang}): ${sample.text}`);
    assert.equal(result.containsVehicle, true, `${sample.id} should contain a vehicle`);
  }
});
