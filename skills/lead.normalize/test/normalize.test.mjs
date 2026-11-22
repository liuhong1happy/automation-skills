import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  fingerprintOf,
  normalizeEmail,
  normalizeLeads,
  normalizeParams,
  normalizePhone,
  normalizeSite,
  normalizeUsername,
} from '../src/normalize.mjs';
import * as skill from '../src/skill.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const records = JSON.parse(readFileSync(path.join(here, 'fixtures/records.json'), 'utf8'));

function run(extra = {}) {
  return normalizeLeads(
    normalizeParams({
      records,
      defaultSite: 'facebook.com',
      defaultAccount: 'facebook-main',
      defaultCountryCode: '234',
      ...extra,
    }),
  );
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

test('phone normalization handles local, +, 00, (0) and extension variants', () => {
  const cases = [
    ['0803 123 4567', '234', '+2348031234567'],
    ['+234 (0)803-123-4567', '234', '+2348031234567'],
    ['002348031234567', '234', '+2348031234567'],
    ['+2348031234567', '234', '+2348031234567'],
    ['2348031234567', '234', '+2348031234567'],
    ['08031234567 ext 22', '234', '+2348031234567'],
    ['+1 (555) 010-9999', '', '+15550109999'],
    ['0803 123 4567', '', null],
    ['123', '234', null],
    ['abc', '234', null],
    ['+12345', '', null],
  ];
  for (const [input, cc, expected] of cases) {
    const result = normalizePhone(input, cc);
    assert.equal(result.e164, expected, `${input} (cc=${cc}) -> ${result.e164}`);
    assert.equal(result.valid, expected !== null);
    assert.equal(result.raw, input);
  }
  assert.equal(normalizePhone('0803 123 4567', '').reason, 'missing_country_code');
  assert.equal(normalizePhone('123', '234').reason, 'too_short');
  assert.equal(normalizePhone('abc', '234').reason, 'invalid_characters');
  assert.equal(normalizePhone('', '234').reason, 'empty');
});

test('defaultCountryCode strips a trunk 0 after the country code in all three forms', () => {
  const forms = ['08031234567', '23408031234567', '+23408031234567'];
  const normalized = forms.map((input) => normalizePhone(input, '234').e164);
  assert.deepEqual(normalized, ['+2348031234567', '+2348031234567', '+2348031234567']);

  const result = normalizeLeads(normalizeParams({
    records: forms.map((phone) => ({ site: 'x.com', account: 'a', phone })),
    defaultCountryCode: '234',
  }));
  assert.equal(result.counts.unique, 1);
  assert.equal(result.counts.duplicates, 2);
  // 意大利号码的前导 0 保留。
  assert.equal(normalizePhone('390612345678', '39').e164, '+390612345678');
});

test('email normalization lowercases, trims and validates', () => {
  assert.equal(normalizeEmail('  Ada@Example.COM ').normalized, 'ada@example.com');
  const idn = normalizeEmail('user@例子.公司');
  assert.equal(idn.valid, true);
  assert.match(idn.normalized, /^user@xn--/);
  for (const bad of ['not-an-email', 'a@b', 'a b@c.com', '.a@b.com', 'a..b@c.com', '']) {
    assert.equal(normalizeEmail(bad).valid, false, bad);
  }
  assert.equal(normalizeEmail('a@b.com').reason, null);
  assert.equal(normalizeEmail('').reason, 'empty');
});

test('username normalization trims, strips @, lowercases and derives from profile URLs', () => {
  assert.equal(normalizeUsername(' @Ada_Cars ').normalized, 'ada_cars');
  assert.equal(normalizeUsername('https://facebook.com/Ada.Cars').normalized, 'ada.cars');
  assert.equal(normalizeUsername('https://facebook.com/ada.cars/').normalized, 'ada.cars');
  assert.equal(
    normalizeUsername('', 'https://facebook.com/profile.php?id=10001').normalized,
    'id:10001',
  );
  assert.equal(normalizeUsername('@bad name').valid, false);
  assert.equal(normalizeUsername('').reason, 'empty');
});

test('normalizeSite strips protocol, path, port, www and lowercases', () => {
  assert.equal(normalizeSite('https://www.Facebook.com:443/groups/1'), 'facebook.com');
  assert.equal(normalizeSite('Facebook.com/'), 'facebook.com');
  assert.equal(normalizeSite('facebook'), 'facebook');
  assert.equal(normalizeSite(''), '');
});

test('fingerprint is sha256 of site|account|normalized identity and is stable', () => {
  const one = normalizePhone('0803 123 4567', '234');
  const two = normalizePhone('+234 (0)803-123-4567', '234');
  const a = fingerprintOf('facebook.com', 'facebook-main', { type: 'phone', value: one.e164 });
  const b = fingerprintOf('facebook.com', 'facebook-main', { type: 'phone', value: two.e164 });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(
    a,
    fingerprintOf('jiji.ng', 'facebook-main', { type: 'phone', value: one.e164 }),
  );
  assert.notEqual(
    a,
    fingerprintOf('facebook.com', 'other', { type: 'phone', value: one.e164 }),
  );
  assert.equal(fingerprintOf('facebook.com', 'facebook-main', null), null);
});

test('fingerprint encoding cannot collide when site/account contain separators', () => {
  const identity = { type: 'phone', value: '+2348031234567' };
  const a = fingerprintOf('a|b', 'c', identity);
  const b = fingerprintOf('a', 'b|c', identity);
  assert.notEqual(a, b);
  assert.notEqual(
    fingerprintOf('a', 'b', { type: 'phone', value: 'c:d' }),
    fingerprintOf('a', 'b:c', { type: 'phone', value: 'd' }),
  );
});

test('fingerprint uses HMAC when a tenant secret is provided', () => {
  const identity = { type: 'email', value: 'buyer@example.com' };
  const plain = fingerprintOf('x.com', 'a', identity);
  const hmac1 = fingerprintOf('x.com', 'a', identity, 'tenant-secret');
  const hmac2 = fingerprintOf('x.com', 'a', identity, 'tenant-secret');
  assert.match(hmac1, /^[0-9a-f]{64}$/);
  assert.equal(hmac1, hmac2);
  assert.notEqual(plain, hmac1);
  assert.notEqual(hmac1, fingerprintOf('x.com', 'a', identity, 'other-secret'));
});

test('tenant secret flows through normalizeLeads and reports the scheme', () => {
  const result = normalizeLeads(normalizeParams({
    records: [{ site: 'x.com', account: 'a', phone: '+2348031234567' }],
    fingerprintSecret: 'tenant-secret',
  }));
  assert.equal(result.fingerprintScheme, 'hmac-sha256');
  assert.equal(
    result.leads[0].fingerprint,
    fingerprintOf('x.com', 'a', { type: 'phone', value: '+2348031234567' }, 'tenant-secret'),
  );
  const plain = normalizeLeads(normalizeParams({
    records: [{ site: 'x.com', account: 'a', phone: '+2348031234567' }],
  }));
  assert.equal(plain.fingerprintScheme, 'sha256');
  assert.notEqual(plain.leads[0].fingerprint, result.leads[0].fingerprint);
});

test('trunk zero after a known country code is normalized without a default country code', () => {
  const withZero = normalizePhone('+23408031234567', '');
  const canonical = normalizePhone('+2348031234567', '');
  assert.equal(withZero.e164, '+2348031234567');
  assert.equal(withZero.e164, canonical.e164);
  assert.equal(
    fingerprintOf('x.com', 'a', { type: 'phone', value: withZero.e164 }),
    fingerprintOf('x.com', 'a', { type: 'phone', value: canonical.e164 }),
  );
  // 不能把 NANP 号码误读成 +12...
  assert.equal(normalizePhone('+12025550123', '').e164, '+12025550123');
  // 意大利的前导 0 是号码本身。
  assert.equal(normalizePhone('+390612345678', '').e164, '+390612345678');
});

test('numeric profile URL segments become id:<n> like profile.php?id=', () => {
  assert.equal(normalizeUsername('', 'https://facebook.com/people/Name/123').normalized, 'id:123');
  assert.equal(normalizeUsername('', 'https://facebook.com/profile.php?id=123').normalized, 'id:123');
  assert.equal(normalizeUsername('', 'https://facebook.com/ada.cars/').normalized, 'ada.cars');
});

test('normalizeLeads dedupes the same site+account+phone across sources', () => {
  const result = run();
  const first = result.records[0];
  assert.equal(first.valid, true);
  assert.equal(first.identity.type, 'phone');
  assert.equal(first.identity.value, '+2348031234567');
  assert.equal(first.phone.e164, '+2348031234567');
  assert.equal(first.email.normalized, 'ada@example.com');
  assert.equal(first.username.normalized, 'ada_cars');

  // 0/1/2 是同一个号码在三条来源下的三种写法。
  assert.equal(result.records[1].fingerprint, first.fingerprint);
  assert.equal(result.records[2].fingerprint, first.fingerprint);

  const group = result.duplicateGroups.find((item) => item.fingerprint === first.fingerprint);
  assert.ok(group);
  assert.deepEqual(group.canonicalIndex, 0);
  assert.deepEqual(group.duplicateIndexes, [1, 2]);
  assert.equal(group.count, 3);
  assert.equal(new Set(group.sources).size, 3);

  const lead = result.leads.find((item) => item.fingerprint === first.fingerprint);
  assert.deepEqual(lead.indexes, [0, 1, 2]);
  assert.equal(lead.duplicateCount, 2);
  assert.equal(lead.sources.length, 3);
});

test('same phone on another site or account is not merged', () => {
  const result = run();
  const base = result.records[0].fingerprint;
  assert.notEqual(result.records[3].fingerprint, base); // jiji.ng
  assert.notEqual(result.records[4].fingerprint, base); // other account
  assert.equal(result.records[3].phone.e164, '+2348031234567');
  assert.equal(result.records[4].phone.e164, '+2348031234567');
});

test('email, username and profile-id identities are recognized', () => {
  const result = run();
  assert.equal(result.records[5].identity.type, 'email');
  assert.equal(result.records[5].identity.value, 'buyer@example.com');
  assert.equal(result.records[6].identity.type, 'username');
  assert.equal(result.records[6].identity.value, 'buyer_ng');
  assert.equal(result.records[7].identity.type, 'username');
  assert.equal(result.records[7].identity.value, 'id:10001');
  assert.equal(result.records[7].profileUrl, 'https://facebook.com/profile.php?id=10001');
});

test('invalid records are kept, counted and explained instead of being dropped', () => {
  const result = run();
  assert.equal(result.records.length, records.length);
  assert.equal(result.records[10].valid, false);
  assert.deepEqual(result.records[10].reasons, ['missing_identity']);
  assert.deepEqual(result.records[11].reasons, ['not_an_object']);
  assert.equal(result.records[11].valid, false);

  const byIndex = Object.fromEntries(result.records.map((record) => [record.index, record]));
  assert.equal(byIndex[8].valid, true); // 电话无效但 source 兜底成身份
  assert.deepEqual(byIndex[8].reasons, ['phone_too_short']);
  assert.equal(byIndex[8].identity.type, 'source');
  assert.equal(byIndex[9].valid, true);
  assert.deepEqual(byIndex[9].reasons, ['email_invalid_format']);
  assert.equal(byIndex[9].identity.type, 'source');

  assert.deepEqual(result.counts, {
    total: 12,
    valid: 10,
    invalid: 2,
    unique: 8,
    duplicates: 2,
    duplicateGroups: 1,
    invalidPhone: 1,
    invalidEmail: 1,
    invalidUsername: 0,
    missingIdentity: 1,
  });
  assert.equal(result.invalidReasons.phone_too_short, 1);
  assert.equal(result.invalidReasons.email_invalid_format, 1);
  assert.equal(result.invalidReasons.missing_identity, 1);
  assert.equal(result.invalidReasons.not_an_object, 1);
});

test('__proto__/constructor keys land in extra without polluting prototypes', () => {
  const record = JSON.parse(
    '{"site":"x.com","account":"a","phone":"+2348031234567",'
    + '"__proto__":{"polluted":true},"constructor":"ctor"}',
  );
  const result = normalizeLeads(normalizeParams({ records: [record] }));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result.records[0].extra.__proto__)), { polluted: true });
  assert.equal(result.records[0].extra.constructor, 'ctor');
});

test('extra fields are preserved by default and can be turned off', () => {
  const result = run();
  assert.equal(result.records[0].extra.dealer_tier, 'gold');
  const without = run({ includeExtra: false });
  assert.equal(without.records[0].extra, null);
});

test('defaultSite/defaultAccount apply to records that omit them', () => {
  const result = normalizeLeads(normalizeParams({
    records: [{ source: 'https://x.test/1', phone: '0803 123 4567' }],
    defaultSite: 'www.Example.com/path',
    defaultAccount: 'acct-1',
    defaultCountryCode: 234,
  }));
  assert.equal(result.records[0].site, 'example.com');
  assert.equal(result.records[0].account, 'acct-1');
  assert.equal(result.records[0].phone.e164, '+2348031234567');
});

test('per-record countryCode overrides the default and invalid values are reported', () => {
  const result = normalizeLeads(normalizeParams({
    records: [
      { site: 'x.com', account: 'a', phone: '08031234567', countryCode: '+1' },
      { site: 'x.com', account: 'a', phone: '08031234567', countryCode: 'nope' },
    ],
  }));
  assert.equal(result.records[0].phone.e164, '+18031234567');
  assert.equal(result.records[1].reasons.includes('countryCode_invalid'), true);
});

test('empty input yields explicit zero counts rather than throwing', () => {
  const result = normalizeLeads(normalizeParams({ records: [] }));
  assert.deepEqual(result.counts, {
    total: 0,
    valid: 0,
    invalid: 0,
    unique: 0,
    duplicates: 0,
    duplicateGroups: 0,
    invalidPhone: 0,
    invalidEmail: 0,
    invalidUsername: 0,
    missingIdentity: 0,
  });
  assert.deepEqual(result.leads, []);
  assert.deepEqual(result.invalidReasons, {});
});

test('normalizeLeads does not mutate the input records', () => {
  const snapshot = JSON.parse(JSON.stringify(records));
  run();
  assert.deepEqual(records, snapshot);
});

test('normalizeParams validates shapes, country code and record limit', () => {
  assert.throws(() => normalizeParams(null), (error) => error.code === 'invalid_params');
  assert.throws(() => normalizeParams({ records: 'x' }), (error) => error.code === 'invalid_params');
  assert.throws(
    () => normalizeParams({ records: [], defaultCountryCode: 'abc' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ records: [], includeExtra: 'yes' }),
    (error) => error.code === 'invalid_params',
  );
  assert.throws(
    () => normalizeParams({ records: new Array(10001).fill({}) }),
    (error) => error.code === 'invalid_params',
  );
  const params = normalizeParams({ records: [], defaultCountryCode: '+234' });
  assert.equal(params.defaultCountryCode, '234');
  assert.equal(params.includeExtra, true);
});

test('execute returns the normalized result and maps InputError to SkillError', async () => {
  const ctx = { sdk: fakeSdk(), log() {}, signal: null };
  const result = await skill.execute({
    params: {
      records: records.slice(0, 3),
      defaultCountryCode: '234',
      defaultSite: 'facebook.com',
      defaultAccount: 'facebook-main',
    },
    ctx,
  });
  assert.equal(result.counts.total, 3);
  assert.equal(result.counts.unique, 1);
  assert.equal(result.counts.duplicates, 2);

  await assert.rejects(
    () => skill.execute({ params: { records: 'nope' }, ctx }),
    (error) => {
      assert.equal(error.name, 'SkillError');
      assert.equal(error.code, 'invalid_params');
      return true;
    },
  );
});

test('runner-injected fingerprint secret wins and conflicts are rejected', async () => {
  const ctx = {
    sdk: { ...fakeSdk(), tenantSecret: 'runner-secret' },
    log() {},
    signal: null,
  };
  const records = [{ site: 'x.com', account: 'a', phone: '+2348031234567' }];

  const runner = await skill.execute({ params: { records }, ctx });
  assert.equal(runner.fingerprintScheme, 'hmac-sha256');
  assert.equal(
    runner.leads[0].fingerprint,
    fingerprintOf('x.com', 'a', { type: 'phone', value: '+2348031234567' }, 'runner-secret'),
  );

  const same = await skill.execute({
    params: { records, fingerprintSecret: 'runner-secret' },
    ctx,
  });
  assert.equal(same.leads[0].fingerprint, runner.leads[0].fingerprint);

  await assert.rejects(
    () => skill.execute({
      params: { records, fingerprintSecret: 'caller-secret' },
      ctx,
    }),
    (error) => error.name === 'SkillError'
      && error.code === 'invalid_params'
      && /conflicts/.test(error.message),
  );
});

test('InputError is exported for downstream callers', () => {
  assert.ok(new InputError('invalid_params', 'x') instanceof Error);
});
