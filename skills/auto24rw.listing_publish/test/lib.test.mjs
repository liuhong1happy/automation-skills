import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ParamError,
  buildResult,
  buildSellLeadInput,
  maskPhone,
  normalizeParams,
  normalizePhone,
  resolveModelAlias,
} from '../src/lib.mjs';

const base = {
  make: 'Toyota',
  model: 'Corolla',
  year: 2024,
  mileageKm: 35000,
  licensePlate: 'RAD 123 A',
  firstName: 'Sonia',
  lastName: 'Schlief',
  city: 'Kigali',
  email: 'sonia@example.com',
  phone: '0788123456',
};

test('normalizeParams defaults and labels', () => {
  const p = normalizeParams(base);
  assert.equal(p.make, 'Toyota');
  assert.equal(p.model, 'Corolla');
  assert.equal(p.year, 2024);
  assert.equal(p.mileageKm, 35000);
  assert.equal(p.fuel, 'petrol');
  assert.equal(p.fuelLabel, 'Petrol');
  assert.equal(p.vehicleTypeLabel, 'Private Vehicle');
  assert.equal(p.ownerLabel, '1st owner');
  assert.equal(p.titleLabel, 'Mr');
  assert.equal(p.phone, '+250788123456');
  assert.equal(p.firstRegistration, 'rwanda');
  assert.equal(p.dryRun, true);
  assert.equal(p.accountRef, 'auto24rw-main');
});

test('normalizeParams rejects overseas first registration', () => {
  assert.throws(() => normalizeParams({ ...base, firstRegistration: 'abroad' }), (err) => {
    assert.ok(err instanceof ParamError);
    assert.equal(err.code, 'unsupported_vehicle');
    return true;
  });
});

test('normalizeParams validation', () => {
  assert.throws(() => normalizeParams({ ...base, make: '' }), ParamError);
  assert.throws(() => normalizeParams({ ...base, year: 1900 }), ParamError);
  assert.throws(() => normalizeParams({ ...base, mileageKm: -1 }), ParamError);
  assert.throws(() => normalizeParams({ ...base, licensePlate: '' }), ParamError);
  assert.throws(() => normalizeParams({ ...base, email: 'bad' }), ParamError);
  assert.throws(() => normalizeParams({ ...base, phone: '123' }), ParamError);
  assert.equal(normalizeParams({ ...base, fuel: 'hybrid' }).fuel, 'petrol_hybrid');
  assert.throws(() => normalizeParams({ ...base, fuel: 'hydrogen' }), ParamError);
});

test('normalizePhone and masking', () => {
  assert.equal(normalizePhone('0788 123 456'), '+250788123456');
  assert.equal(normalizePhone('788123456'), '+250788123456');
  assert.equal(normalizePhone('+250 788 123 456'), '+250788123456');
  assert.equal(normalizePhone('+8613648091632'), '+8613648091632');
  assert.equal(maskPhone('+250788123456'), '+250***56');
  assert.equal(resolveModelAlias('兰德酷路泽'), 'LANDCRUISER');
  assert.equal(resolveModelAlias('兰德酷路泽 进口'), 'LANDCRUISER');
  assert.equal(resolveModelAlias('Corolla'), 'Corolla');
});

test('buildSellLeadInput matches site payload shape', () => {
  const p = normalizeParams(base);
  const input = buildSellLeadInput(p);
  assert.deepEqual(input, {
    vehicleType: 'private',
    makeName: 'toyota',
    makeModelName: 'Corolla',
    trim: undefined,
    year: '2024',
    licensePlateNum: 'RAD 123 A',
    mileage: '35000',
    fuelType: 'Petrol',
    firstRegistration: 'rwanda',
    numOfOwner: '1st owner',
    civility: 'Mr',
    city: 'Kigali',
    fullName: 'Sonia Schlief',
    email: 'sonia@example.com',
    phoneNumber: { code: '250', number: '788123456' },
  });
  const r = buildResult({ status: 'submitted', dryRun: false, make: 'Toyota', model: 'Corolla', year: 2024, leadId: 'abc', phone: p.phone });
  assert.equal(r.site, 'auto24rw');
  assert.equal(r.leadId, 'abc');
  assert.equal(r.phoneMasked, '+250***56');
});
