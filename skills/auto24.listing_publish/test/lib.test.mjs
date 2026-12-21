import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SITE_IDS,
  buildLeadPayload,
  chooseMileageOption,
  maskPhone,
  mileageRangeFor,
  normalizeCondition,
  normalizeFuel,
  normalizeParams,
  normalizeTransmission,
  phonePrefix,
  resolveSiteConfig,
} from '../src/lib.mjs';
import { id, version } from '../src/skill.mjs';

const base = {
  site: 'auto24ci',
  make: 'Toyota',
  model: 'Corolla',
  year: 2021,
  mileageKm: 60000,
  phone: '+8613648091632',
};

test('identity and supported sites', () => {
  assert.equal(id, 'auto24.listing_publish');
  assert.equal(version, '0.1.0');
  assert.deepEqual(SITE_IDS, ['auto24ci', 'auto24ma', 'auto24sn', 'auto24za']);
  assert.equal(resolveSiteConfig('auto24ci').formUrl, 'https://auto24.ci/en/sell-car');
  assert.equal(resolveSiteConfig('auto24za').formUrl, 'https://auto24.co.za/sell-car');
  assert.equal(resolveSiteConfig('auto24ci').accountRef, 'auto24ci-main');
});

test('normalizeParams defaults and validation', () => {
  const p = normalizeParams(base);
  assert.equal(p.transmission, 'automatic');
  assert.equal(p.fuel, 'petrol');
  assert.equal(p.condition, 'good');
  assert.equal(p.contactName, '刘红');
  assert.equal(p.dryRun, true);
  assert.equal(p.accountRef, 'auto24ci-main');
  assert.equal(p.mileageRange, 'between50k100k');
  assert.deepEqual(p.phone, { dialCode: '+86', iso: 'cn', national: '13648091632', full: '+8613648091632' });
  assert.throws(() => normalizeParams({ ...base, site: 'auto24rw' }), /unsupported site/);
  assert.throws(() => normalizeParams({ ...base, site: 'x' }), /unsupported site/);
  assert.throws(() => normalizeParams({ ...base, make: ' ' }), /make is required/);
  assert.throws(() => normalizeParams({ ...base, year: 'abc' }), /year must be an integer/);
});

test('aliases and mappings', () => {
  assert.equal(normalizeTransmission('Manual'), 'manual');
  assert.equal(normalizeFuel('Essence'), 'petrol');
  assert.equal(normalizeFuel('Diesel'), 'diesel');
  assert.equal(normalizeFuel('plug-in hybrid'), 'phev');
  assert.equal(normalizeCondition('used'), 'good');
  assert.equal(normalizeCondition('excellent'), 'excellent');
  assert.equal(mileageRangeFor(5000), 'lt10k');
  assert.equal(mileageRangeFor(20000), 'between10k50k');
  assert.equal(mileageRangeFor(50000), 'between50k100k');
  assert.equal(mileageRangeFor(120000), 'gt100k');
});

test('chooseMileageOption matches site option text', () => {
  const opts = [
    'LESS THAN 10 000 KM',
    'BETWEEN 10 000 AND 50 000 KM',
    'BETWEEN 50 000 AND 100 000 KM',
    'MORE THAN 100 000 KM',
  ];
  assert.equal(chooseMileageOption(opts, 5000), opts[0]);
  assert.equal(chooseMileageOption(opts, 25000), opts[1]);
  assert.equal(chooseMileageOption(opts, 60000), opts[2]);
  assert.equal(chooseMileageOption(opts, 150000), opts[3]);
});

test('phone parsing', () => {
  assert.equal(phonePrefix('+86 136 4809 1632').iso, 'cn');
  assert.equal(phonePrefix('+225 01 03 61 16 16').dialCode, '+225');
  assert.equal(phonePrefix('+27 10 157 1355').iso, 'za');
  assert.equal(phonePrefix('13648091632', 'cn').full, '+8613648091632');
  assert.throws(() => phonePrefix('13648091632'), /must include a dial code/);
  assert.equal(maskPhone('+8613648091632').includes('1364809'), false);
});

test('buildLeadPayload matches AUTO24 API contract', () => {
  const p = normalizeParams(base);
  assert.deepEqual(buildLeadPayload(p), {
    brandName: 'Toyota',
    modelName: 'Corolla',
    fuelType: 'petrol',
    transmission: 'automatic',
    condition: 'good',
    mileage: '50000-100000',
    year: 2021,
    fullName: '刘红',
    phoneNumber: { code: '+86', number: '13648091632' },
  });
});
