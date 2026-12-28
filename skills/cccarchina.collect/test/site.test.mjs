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
  assert.equal(id, 'cccarchina.collect');
  assert.equal(version, '0.1.0');
  assert.deepEqual([...site.hosts], ['cccarchina.com', 'www.cccarchina.com']);
});

test('parseUrl accepts own site detail pages only', () => {
  const ok = parseUrl('https://cccarchina.com/en/vehicle/LVGDC46A3EG594515', site, TestSkillError);
  assert.equal(ok.vin, 'LVGDC46A3EG594515');
  assert.equal(ok.url.hostname, 'cccarchina.com');

  for (const bad of [
    'https://evil.example/en/vehicle/LVGDC46A3EG594515',
    'https://www.sinoautocars.com/en/vehicle/LVGDC46A3EG594515',
    'https://cccarchina.com/en/cars/LVGDC46A3EG594515',
    'https://cccarchina.com/vehicle/LVGDC46A3EG594515',
    'ftp://cccarchina.com/en/vehicle/LVGDC46A3EG594515',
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
