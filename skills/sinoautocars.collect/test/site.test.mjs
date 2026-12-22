import test from 'node:test';
import assert from 'node:assert/strict';

import { site } from '../src/site.mjs';
import { parseUrl, id, version } from '../src/skill.mjs';

class TestSkillError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

test('collect skill exposes expected id/version and site hosts', () => {
  assert.equal(id, 'sinoautocars.collect');
  assert.equal(version, '1.2.0');
  assert.deepEqual([...site.hosts], ['sinoautocars.com', 'www.sinoautocars.com']);
});

test('parseUrl accepts own site detail pages only', () => {
  const ok = parseUrl('https://www.sinoautocars.com/en/vehicle/LVGDC46A3EG594515', site, TestSkillError);
  assert.equal(ok.vin, 'LVGDC46A3EG594515');
  assert.equal(ok.url.hostname, 'www.sinoautocars.com');

  for (const bad of [
    'https://evil.example/en/vehicle/LVGDC46A3EG594515',
    'https://www.china-usedcar.com/en/vehicle/LVGDC46A3EG594515',
    'https://www.sinoautocars.com/en/cars/LVGDC46A3EG594515',
    'https://www.sinoautocars.com/vehicle/LVGDC46A3EG594515',
    'ftp://www.sinoautocars.com/en/vehicle/LVGDC46A3EG594515',
    '',
    null,
  ]) {
    assert.throws(
      () => parseUrl(bad, site, TestSkillError),
      (error) => error instanceof TestSkillError && error.code === 'url_not_allowed',
      `should reject ${bad}`,
    );
  }
});
