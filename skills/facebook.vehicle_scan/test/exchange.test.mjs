import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EXCHANGE_RATES,
  InputError,
  buildTermSets,
  convertPriceToUsd,
  extractVehiclesFromText,
  normalizeExchangeRates,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');

async function loadTerms() {
  const [vehicle, buyer] = await Promise.all([
    readFile(path.join(DATA, 'vehicle_terms.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'buyer_terms.json'), 'utf8').then(JSON.parse),
  ]);
  return buildTermSets(vehicle, buyer);
}

test('exchangeRates: default table is USD-based and covers required currencies', () => {
  assert.equal(DEFAULT_EXCHANGE_RATES.base, 'USD');
  for (const code of [
    'NGN', 'GHS', 'KES', 'TZS', 'UGX', 'ZAR', 'EGP', 'MAD', 'XOF', 'XAF',
    'ETB', 'VND', 'IDR', 'THB', 'MYR', 'PHP', 'KZT', 'UZS', 'KGS', 'RUB',
    'CNY', 'AED', 'SAR',
  ]) {
    assert.ok(DEFAULT_EXCHANGE_RATES.rates[code] > 0, `${code} missing`);
  }
});

test('priceUsd: NGN -> USD with a custom rate, rounded to 2 decimals', async () => {
  const terms = await loadTerms();
  const [vehicle] = extractVehiclesFromText(
    '2019 Toyota Camry for sale, price N1,500,000',
    { terms, exchangeRates: normalizeExchangeRates({ base: 'USD', rates: { NGN: 1500 } }) },
  );
  assert.equal(vehicle.price, 1500000);
  assert.equal(vehicle.currency, 'NGN');
  assert.equal(vehicle.priceUsd, 1000);

  const [odd] = extractVehiclesFromText(
    '2019 Toyota Camry for sale, price N1,000,000',
    { terms, exchangeRates: { base: 'USD', rates: { NGN: 1500 } } },
  );
  assert.equal(odd.priceUsd, 666.67);
});

test('priceUsd: USD -> USD, default rates, and missing/invalid rates stay null', async () => {
  const terms = await loadTerms();
  const [usd] = extractVehiclesFromText('BYD Song Plus 2022, $18,500', { terms });
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.priceUsd, 18500);

  const [defaultNgn] = extractVehiclesFromText('2019 Toyota Camry for sale, N15,000,000', { terms });
  assert.equal(defaultNgn.priceUsd, 10000);

  const rates = normalizeExchangeRates({ base: 'USD', rates: { NGN: 1500 } });
  const [missing] = extractVehiclesFromText('2019 Toyota Camry for sale, GHS 120,000', {
    terms,
    exchangeRates: rates,
  });
  assert.equal(missing.currency, 'GHS');
  assert.equal(missing.priceUsd, null);

  for (const badRate of [0, -1, 'abc', null, Number.NaN]) {
    const [vehicle] = extractVehiclesFromText('2019 Toyota Camry for sale, N1,500,000', {
      terms,
      exchangeRates: normalizeExchangeRates({ base: 'USD', rates: { NGN: badRate } }),
    });
    assert.equal(vehicle.priceUsd, null, `rate ${String(badRate)} should be ignored`);
  }
});

test('normalizeExchangeRates: drops invalid entries, keeps valid ones, applies base', () => {
  const normalized = normalizeExchangeRates({
    base: 'usd',
    rates: { NGN: 1500, GHS: 'bad', kes: 129, BADCODE: 5, ZAR: 0 },
  });
  assert.equal(normalized.base, 'USD');
  assert.equal(normalized.rates.NGN, 1500);
  assert.equal(normalized.rates.KES, 129);
  assert.equal(Object.hasOwn(normalized.rates, 'GHS'), false);
  assert.equal(Object.hasOwn(normalized.rates, 'BADCODE'), false);
  assert.equal(normalized.rates.ZAR, undefined);
  assert.equal(normalized.rates.USD, 1);

  // base 非 USD：先折成 base，再乘 rates.USD。
  assert.equal(convertPriceToUsd(1500, 'NGN', {
    base: 'EUR', rates: { EUR: 1, NGN: 1500, USD: 1.1 },
  }), 1.1);

  assert.throws(() => normalizeExchangeRates([]), (error) => error instanceof InputError);
  assert.throws(() => normalizeExchangeRates({ rates: [] }), (error) => error instanceof InputError);
});
