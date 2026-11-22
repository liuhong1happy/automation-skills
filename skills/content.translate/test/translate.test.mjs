import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  applyGlossary,
  containsCjk,
  normalizeParams,
  protectPlaceholders,
  restorePlaceholders,
  tidy,
  translateFieldText,
  translateFields,
} from '../src/translate.mjs';
import { EN_GLOSSARY } from '../src/glossary.mjs';
import * as skill from '../src/skill.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(here, 'fixtures/fields.json'), 'utf8'));

function paramsFor(fields, extra = {}) {
  return normalizeParams({ fields, ...extra });
}

function fakeSdk() {
  class SkillError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'SkillError';
      this.code = code;
    }
  }
  return { SkillError };
}

test('glossary translates a fully covered car title without leftover CJK', () => {
  const result = translateFieldText('2012款丰田汉兰达 2.7L 自动挡 汽油 白色', EN_GLOSSARY);
  assert.equal(result.status, 'translated');
  assert.equal(result.changed, true);
  assert.equal(result.remainingCjk, 0);
  assert.equal(containsCjk(result.text), false);
  assert.match(result.text, /2012/);
  assert.match(result.text, /Toyota Highlander/);
  assert.match(result.text, /Automatic/);
  assert.match(result.text, /Petrol/);
  assert.match(result.text, /White/);
});

test('placeholders protect VIN, URL, price and phone and are restored byte-for-byte', () => {
  const source = fixture.description;
  const { masked, tokens } = protectPlaceholders(source);
  const types = tokens.map((token) => token.type).sort();
  assert.deepEqual(types, ['phone', 'price', 'url', 'vin']);
  assert.equal(masked.includes('LVGDC46A3EG594515'), false);
  assert.equal(masked.includes('https://example.com/car/1'), false);
  assert.equal(restorePlaceholders(masked, tokens), source);

  const result = translateFieldText(source, EN_GLOSSARY);
  for (const value of [
    'LVGDC46A3EG594515',
    'https://example.com/car/1',
    '¥98,000',
    '+234 803 123 4567',
  ]) {
    assert.ok(result.text.includes(value), `expected ${value} in ${result.text}`);
  }
  // 价格/电话/URL 被保护后，不应被当作中文残留。
  assert.equal(result.status, 'translated', result.text);
});

test('protectPlaceholders does not double-wrap prices that contain currency words', () => {
  const { tokens } = protectPlaceholders('价格 98,000元，约 12万元');
  const prices = tokens.filter((token) => token.type === 'price').map((token) => token.value);
  assert.deepEqual(prices, ['98,000元', '12万元']);
});

test('applyGlossary prefers longer phrases and reports hit count', () => {
  const { text, hits } = applyGlossary('丰田汉兰达', EN_GLOSSARY);
  assert.equal(hits, 1);
  assert.match(tidy(text), /^Toyota Highlander$/);
});

test('tidy collapses spaces and converts Chinese punctuation', () => {
  assert.equal(
    tidy('  Toyota   Highlander ，  Automatic 。 '),
    'Toyota Highlander, Automatic.',
  );
});

test('translateFields keeps every input field and labels partial/untranslated honestly', async () => {
  const normalized = paramsFor({
    title: '2012款丰田汉兰达 2.7L 自动挡 汽油 白色',
    description: fixture.description,
    highlights: fixture.highlights,
    unknown_note: '隐藏配置',
    seats: 7,
    price: '¥98,000',
  });
  const result = await translateFields({ ...normalized, llm: null });

  assert.equal(result.targetLang, 'en');
  assert.equal(result.engine, 'glossary');
  assert.deepEqual(
    result.fields.map((field) => field.field),
    ['title', 'description', 'highlights', 'unknown_note', 'seats', 'price'],
  );
  assert.deepEqual(Object.keys(result.translations), [
    'title', 'description', 'highlights', 'unknown_note', 'seats', 'price',
  ]);

  const byField = Object.fromEntries(result.fields.map((field) => [field.field, field]));
  assert.equal(byField.title.status, 'translated');
  assert.equal(byField.description.status, 'translated');
  assert.equal(byField.highlights.status, 'translated');
  assert.equal(byField.unknown_note.status, 'untranslated');
  assert.equal(byField.unknown_note.text, '隐藏配置');
  assert.equal(byField.seats.status, 'copied');
  assert.equal(result.translations.seats, 7);
  assert.equal(byField.price.status, 'preserved');
  assert.equal(result.translations.price, '¥98,000');

  assert.equal(result.counts.totalFields, 6);
  assert.equal(result.counts.translated, 3);
  assert.equal(result.counts.untranslated, 1);
  assert.equal(result.counts.copied, 1);
  assert.equal(result.counts.preserved, 1);
  assert.equal(result.counts.partial, 0);
  assert.ok(result.counts.protectedTokens >= 4);
});

test('partially covered text is marked partial and keeps the untranslated CJK', async () => {
  const normalized = paramsFor({ note: '隐藏配置，另有 12万元 的价格' });
  const result = await translateFields({ ...normalized, llm: null });
  const field = result.fields[0];
  assert.equal(field.status, 'partial');
  assert.ok(field.remainingCjk > 0);
  assert.ok(field.text.includes('隐藏配置'));
  assert.ok(field.text.includes('12万元'));
  assert.equal(result.counts.partial, 1);
});

test('control characters are stripped from source and LLM output', async () => {
  const normalized = paramsFor({ title: '丰田\u0000汉兰达' });
  const deterministic = await translateFields({ ...normalized, llm: null });
  assert.equal(deterministic.fields[0].source, '丰田汉兰达');
  assert.equal(deterministic.translations.title.includes('\u0000'), false);

  const llm = await translateFields({
    ...paramsFor({ title: '丰田' }),
    llm: async () => 'Toyota\u0007 Highlander\u001b',
  });
  assert.equal(llm.translations.title, 'Toyota Highlander');
});

test('reserved field names are rejected and translations use a null prototype', async () => {
  const fields = JSON.parse('{"title":"丰田","__proto__":"x"}');
  assert.throws(
    () => normalizeParams({ fields }),
    (error) => error instanceof InputError && error.code === 'invalid_params',
  );
  const result = await translateFields({
    ...paramsFor({ title: '丰田' }),
    llm: null,
  });
  assert.equal(Object.getPrototypeOf(result.translations), null);
  assert.equal(result.translations.title, 'Toyota');
});

test('custom glossary overrides the built-in dictionary', () => {
  const normalized = paramsFor({ title: '自造车型' }, { glossary: { 自造车型: 'Custom Model' } });
  const result = translateFieldText(normalized.fields.title, normalized.glossary);
  assert.equal(result.status, 'translated');
  assert.equal(result.text, 'Custom Model');
});

test('preserve list skips whole fields instead of mangling them', async () => {
  const normalized = paramsFor(
    { title: '丰田', price: '¥98,000', vin: 'LVGDC46A3EG594515' },
    { preserve: ['price', 'vin'] },
  );
  const result = await translateFields({ ...normalized, llm: null });
  const byField = Object.fromEntries(result.fields.map((field) => [field.field, field]));
  assert.equal(byField.title.status, 'translated');
  assert.equal(byField.price.status, 'preserved');
  assert.equal(byField.vin.status, 'preserved');
  assert.equal(byField.vin.text, 'LVGDC46A3EG594515');
});

test('non-en target without an injected LLM fails explicitly', async () => {
  const normalized = paramsFor({ title: '丰田汉兰达' }, { targetLang: 'ru' });
  await assert.rejects(
    () => translateFields({ ...normalized, llm: null }),
    (error) => {
      assert.ok(error instanceof InputError);
      assert.equal(error.code, 'unsupported_language');
      return true;
    },
  );
});

test('injected LLM is called once per translatable field, not with one blob', async () => {
  const calls = [];
  const llm = async ({ field, text }) => {
    calls.push({ field, text });
    return text.replace('丰田汉兰达', 'Toyota Highlander').replace('精品车况', 'excellent condition');
  };
  const normalized = paramsFor(
    { title: '丰田汉兰达', description: '精品车况', vin: 'LVGDC46A3EG594515' },
    { targetLang: 'ru' },
  );
  const result = await translateFields({ ...normalized, llm });

  assert.deepEqual(calls.map((call) => call.field), ['title', 'description']);
  assert.equal(result.engine, 'llm');
  assert.equal(result.counts.llmCalls, 2);
  assert.equal(result.counts.llmErrors, 0);
  assert.equal(result.fields[0].engine, 'llm');
  assert.equal(result.fields[0].status, 'translated');
  assert.equal(result.fields[2].status, 'preserved');
  assert.equal(result.translations.title, 'Toyota Highlander');
});

test('LLM keeps protected placeholders; dropping one falls back with an explicit error', async () => {
  const source = '价格 ¥98,000，VIN LVGDC46A3EG594515';
  const good = await translateFields({
    ...paramsFor({ note: source }),
    llm: async ({ text }) => text.replace('价格', 'Price'),
  });
  assert.equal(good.fields[0].status, 'translated');
  assert.equal(good.fields[0].engine, 'llm');
  assert.ok(good.fields[0].text.includes('¥98,000'));
  assert.ok(good.fields[0].text.includes('LVGDC46A3EG594515'));

  const bad = await translateFields({
    ...paramsFor({ note: source }),
    llm: async () => 'Price and VIN removed',
  });
  assert.equal(bad.fields[0].engine, 'glossary');
  assert.equal(bad.fields[0].llmOk, false);
  assert.equal(bad.fields[0].error.code, 'llm_error');
  assert.match(bad.fields[0].error.message, /protected token/);
  assert.equal(bad.counts.llmErrors, 1);
  assert.equal(bad.warnings.length, 1);
  // 词典兜底仍然保护并还原了关键片段。
  assert.ok(bad.fields[0].text.includes('¥98,000'));
});

test('LLM payload marks text as untrusted and defaults to masking PII', async () => {
  const seen = [];
  const normalized = paramsFor({ note: '价格 ¥98,000，VIN LVGDC46A3EG594515' }, { targetLang: 'ru' });
  const result = await translateFields({
    ...normalized,
    llm: async (payload) => {
      seen.push(payload);
      return payload.text;
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].untrusted, true);
  assert.match(seen[0].instruction, /untrusted/i);
  assert.equal(seen[0].text.includes('LVGDC46A3EG594515'), false);
  assert.equal(seen[0].text.includes('¥98,000'), false);
  assert.equal(result.translations.note.includes('LVGDC46A3EG594515'), true);
});

test('allowPii=true opts in to sending raw PII to the injected provider', async () => {
  const seen = [];
  const normalized = paramsFor(
    { note: 'VIN LVGDC46A3EG594515' },
    { targetLang: 'ru', allowPii: true },
  );
  const result = await translateFields({
    ...normalized,
    llm: async ({ text }) => {
      seen.push(text);
      return text.replace('VIN', 'VIN');
    },
  });
  assert.equal(seen[0].includes('LVGDC46A3EG594515'), true);
  assert.equal(result.fields[0].engine, 'llm');
});

test('oversized LLM output is capped and reported', async () => {
  const normalized = paramsFor({ title: '丰田' });
  const result = await translateFields({
    ...normalized,
    llm: async () => 'X'.repeat(30000),
  });
  assert.equal(result.fields[0].llmTruncated, true);
  assert.ok([...result.fields[0].text].length <= 20000);
  assert.ok(result.warnings.some((warning) => /truncated/.test(warning)));
});

test('LLM failure falls back to the glossary without silently claiming success', async () => {
  const normalized = paramsFor({ title: '丰田汉兰达' });
  const result = await translateFields({
    ...normalized,
    llm: async () => {
      throw new Error('provider down');
    },
  });
  assert.equal(result.fields[0].engine, 'glossary');
  assert.equal(result.fields[0].status, 'translated');
  assert.equal(result.fields[0].error.code, 'llm_error');
  assert.equal(result.counts.llmErrors, 1);
  assert.equal(result.warnings.length, 1);
});

test('normalizeParams rejects bad shapes and oversized input', () => {
  assert.throws(() => normalizeParams(null), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({}), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ fields: [] }), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ fields: {} }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ fields: { a: 'x' }, targetLang: 'de' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ fields: { a: 'x' }, preserve: 'vin' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ fields: { a: 'x'.repeat(20001) } }),
    (error) => error.code === 'invalid_params',
  );
  const defaults = normalizeParams({ fields: { a: 'x' } });
  assert.equal(defaults.targetLang, 'en');
  assert.equal(defaults.timeoutMs, 120000);
  assert.ok(defaults.preserveSet.has('vin'));
});

test('execute wires the skill SDK error type and defaults to the glossary engine', async () => {
  const ctx = { sdk: fakeSdk(), log() {}, progress() {}, signal: null };
  const result = await skill.execute({
    params: { fields: { title: '丰田汉兰达', vin: 'LVGDC46A3EG594515' } },
    ctx,
  });
  assert.equal(result.engine, 'glossary');
  assert.equal(result.translations.title, 'Toyota Highlander');
  assert.equal(result.fields[1].status, 'preserved');

  await assert.rejects(
    () => skill.execute({ params: { fields: {} }, ctx }),
    (error) => {
      assert.equal(error.name, 'SkillError');
      assert.equal(error.code, 'invalid_params');
      return true;
    },
  );
});
