import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildWatermarkSvg,
  resolveWatermarkDomain,
  stripSiteLinksFromText,
} from '../src/watermark.mjs';

test('resolveWatermarkDomain：按主页名/id 映射到对应站点', () => {
  assert.equal(resolveWatermarkDomain({ kind: 'page', name: 'Sinoautocars' }, 'text'), 'www.sinoautocars.com');
  assert.equal(resolveWatermarkDomain({ kind: 'page', target: 'page:61596043388599' }, 'text'), 'www.sinoautocars.com');
  assert.equal(resolveWatermarkDomain({ kind: 'page', name: 'China Used Car' }, 'text'), 'www.china-usedcar.com');
  assert.equal(resolveWatermarkDomain({ kind: 'page', target: 'page:61596184412582' }, 'text'), 'www.china-usedcar.com');
  assert.equal(resolveWatermarkDomain({ kind: 'page', name: 'Cccarchina' }, 'text'), 'www.cccarchina.com');
});

test('resolveWatermarkDomain：个人主页/未知主页从正文链接推断，没有链接则 null', () => {
  assert.equal(
    resolveWatermarkDomain({ kind: 'personal', name: '刘红' }, 'Full listing: https://www.china-usedcar.com/en/vehicle/X'),
    'www.china-usedcar.com',
  );
  assert.equal(
    resolveWatermarkDomain({ kind: 'personal', name: '刘红' }, 'SinoAutoCars listing: sinoautocars.com/en/vehicle/X'),
    'www.sinoautocars.com',
  );
  assert.equal(resolveWatermarkDomain({ kind: 'personal', name: '刘红' }, 'no url here'), null);
});

test('stripSiteLinksFromText：去掉追加的 listing 链接整行，保留正文', () => {
  const text = 'A clean 2021 Cayenne in blue.\n\nFull listing with photos: https://www.sinoautocars.com/en/vehicle/WP1AJ29Y7NDA44677';
  assert.equal(stripSiteLinksFromText(text), 'A clean 2021 Cayenne in blue.');
});

test('stripSiteLinksFromText：多语言标签、行内链接、裸域名都能处理', () => {
  assert.equal(
    stripSiteLinksFromText('Belle voiture.\n\nAnnonce complète avec photos: https://www.china-usedcar.com/en/vehicle/X'),
    'Belle voiture.',
  );
  assert.equal(
    stripSiteLinksFromText('See www.sinoautocars.com/en/vehicle/X for details.'),
    'See for details.',
  );
  assert.equal(
    stripSiteLinksFromText('No links here.\n\nSecond paragraph.'),
    'No links here.\n\nSecond paragraph.',
  );
});

test('buildWatermarkSvg：含域名且不含 VIN 占位', () => {
  const svg = buildWatermarkSvg(1440, 1920, 'www.sinoautocars.com');
  assert.match(svg, /www\.sinoautocars\.com/);
  assert.match(svg, /width="1440" height="1920"/);
  assert.match(svg, /text-anchor="end"/);
});
