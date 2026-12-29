import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BODY_ALIASES,
  BRAND_FALLBACK_ALIASES,
  COLOR_ALIASES,
  DESCRIPTION_MAX,
  DRIVE_ALIASES,
  IMAGE_MAX,
  MODEL_FALLBACK_ALIASES,
  InputError,
  TITLE_MAX,
  checkRenderedPhone,
  matchOption,
  modelNameMatches,
  normalizeLocalPrice,
  normalizeParams,
  normalizePhone,
  normalizeText,
  optionAliases,
  parseDisplayedPrice,
  parseImageItem,
  resolveSiteConfig,
} from '../src/lib.mjs';

const NOW = new Date('2026-06-01T00:00:00Z');
const OPTS = { now: NOW };
const codeIs = (code) => (error) => error instanceof InputError && error.code === code;

const base = {
  site: 'cargambia',
  title: '2021 Honda CR-V 240TURBO',
  description: 'Export-ready CR-V from China. EXW, freight and duty on the buyer side.',
  price: 1097000,
  make: 'Honda',
  model: 'CR-V',
  bodyType: 'suv',
  fuel: 'petrol',
  mileageKm: 71440,
  year: 2021,
  color: 'white',
  city: 'Banjul',
  phone: '+8613648091632',
  imageUrls: ['https://static.aispeak.com.cn/cars/crv-1.jpg'],
};

test('normalizeText 归一 en dash / em dash / 不换行空格', () => {
  assert.equal(normalizeText('CR–V'), 'CR-V');
  assert.equal(normalizeText('CR—V'), 'CR-V');
  assert.equal(normalizeText('CR−V'), 'CR-V');
  assert.equal(normalizeText('H6 Coupe'), 'H6 Coupe');
  assert.equal(normalizeText('  Toyota   Corolla '), 'Toyota Corolla');
});

test('modelNameMatches：en dash、空格、大小写都不影响', () => {
  assert.equal(modelNameMatches('CR–V', 'CR-V'), true);
  assert.equal(modelNameMatches('cr-v', 'CR–V'), true);
  assert.equal(modelNameMatches('CRV', 'CR-V'), true);
  assert.equal(modelNameMatches('H6  Coupe', 'H6 Coupe'), true);
  assert.equal(modelNameMatches('Highlander', 'highlander'), true);
  assert.equal(modelNameMatches('RAV4', 'CR-V'), false);
  assert.equal(modelNameMatches('', 'CR-V'), false);
  assert.equal(modelNameMatches(null, 'CR-V'), false);
});

test('matchOption：规范化全等 → 去标点 → 词边界包含；跳过空 value', () => {
  const bodies = [
    { value: '', text: 'Select body' },
    { value: '1', text: '4 Wheel Drives & SUVs' },
    { value: '2', text: 'Sedan' },
  ];
  assert.equal(matchOption(bodies, ['suv']).value, '1');
  assert.equal(matchOption(bodies, ['Saloon']), null);
  assert.equal(matchOption(bodies, ['Sedan']).value, '2');
  assert.equal(matchOption(bodies, ['4 Wheel Drives & SUVs']).value, '1');

  const angola = [{ value: '9', text: '4 discos de roda e SUVs' }];
  assert.equal(matchOption(angola, BODY_ALIASES.suv).value, '9');

  const colors = [{ value: 'a', text: 'Branco' }, { value: 'b', text: 'Preto' }];
  assert.equal(matchOption(colors, COLOR_ALIASES.white).value, 'a');
  assert.equal(matchOption(colors, COLOR_ALIASES.black).value, 'b');

  const drives = [{ value: 'l', text: 'Left' }, { value: 'r', text: 'Right' }];
  assert.equal(matchOption(drives, DRIVE_ALIASES.left).value, 'l');
  assert.equal(matchOption(drives, DRIVE_ALIASES.right).value, 'r');

  assert.equal(matchOption([], ['anything']), null);
  assert.equal(matchOption(null, ['anything']), null);
  assert.equal(matchOption(colors, []), null);
});

test('optionAliases：多语言燃料/颜色/车身别名齐全', () => {
  assert.deepEqual(optionAliases('fuel', 'Petrol'), ['petrol', 'gasoline', 'gasolina', 'essence', 'benzine', 'benzina']);
  assert.ok(optionAliases('fuel', 'Essence').includes('petrol'));
  assert.ok(optionAliases('color', 'Blanc').includes('white'));
  assert.ok(optionAliases('color', 'Black').includes('noir'));
  assert.ok(optionAliases('bodyType', 'SUV').includes('4 discos de roda e suvs'));
  assert.ok(optionAliases('bodyType', 'Berline').includes('sedan'));
  assert.ok(optionAliases('drive', 'left').includes('gauche'));
  assert.throws(() => optionAliases('fuel', 'steam'), codeIs('invalid_params'));
  // 未知颜色允许原样匹配（站点会有 Metallic / Pearl 之类）。
  assert.deepEqual(optionAliases('color', 'Pearl White'), ['Pearl White']);
});

test('normalizeLocalPrice：本币整数，拒绝外币与小数', () => {
  const gambia = resolveSiteConfig('cargambia');
  assert.deepEqual(normalizeLocalPrice(1097000, gambia), {
    amount: 1097000, currency: 'GMD', warning: null,
  });
  assert.equal(normalizeLocalPrice('1,097,000', gambia).amount, 1097000);
  assert.equal(normalizeLocalPrice('1 097 000', gambia).amount, 1097000);
  assert.equal(normalizeLocalPrice('GMD 1,097,000', gambia).amount, 1097000);
  assert.equal(normalizeLocalPrice('gmd 1097000', gambia).amount, 1097000);

  for (const bad of ['USD 12000', '$12000', 'EUR 10000', 'LRD 2503000', '1097.50', '1.097.000,00', 'free', 0, -5, 1.5, true]) {
    assert.throws(
      () => normalizeLocalPrice(bad, gambia),
      codeIs('invalid_params'),
      `reject price ${bad}`,
    );
  }

  // 实测区间硬校验
  assert.equal(normalizeLocalPrice(5539, gambia).amount, 5539);
  assert.equal(normalizeLocalPrice(16619577, gambia).amount, 16619577);
  assert.throws(() => normalizeLocalPrice(5538, gambia), codeIs('invalid_params'));
  assert.throws(() => normalizeLocalPrice(16619578, gambia), codeIs('invalid_params'));

  const carmunu = resolveSiteConfig('carmunu');
  assert.equal(normalizeLocalPrice(66934, carmunu).amount, 66934);
  assert.throws(() => normalizeLocalPrice(66933, carmunu), codeIs('invalid_params'));

  // 未实测区间只告警，不误伤真实本币价
  const liberia = resolveSiteConfig('carliberia');
  const huge = normalizeLocalPrice(60000000, liberia);
  assert.equal(huge.amount, 60000000);
  assert.match(huge.warning, /outside the estimated range/);
});

test('parseDisplayedPrice 解析 autoNumeric 回显', () => {
  assert.equal(parseDisplayedPrice('1,097,000'), 1097000);
  assert.equal(parseDisplayedPrice('1.097.000'), 1097000);
  assert.equal(parseDisplayedPrice('1 097 000'), 1097000);
  assert.equal(parseDisplayedPrice('1,097,000.00'), 1097000);
  assert.equal(parseDisplayedPrice('1 097 000,00'), 1097000);
  assert.equal(parseDisplayedPrice('16 619 577'), 16619577);
  assert.equal(parseDisplayedPrice('GMD 1,097,000'), 1097000);
  assert.equal(parseDisplayedPrice(''), null);
  assert.equal(parseDisplayedPrice('abc'), null);
});

test('phone：E.164 归一 + intl-tel-input 回显校验（Kaadol 国码重复 bug）', () => {
  assert.equal(normalizePhone('+8613648091632'), '+8613648091632');
  assert.equal(normalizePhone(' +86 136 4809 1632 '), '+8613648091632');
  assert.equal(normalizePhone('+220 700 1234'), '+2207001234');
  for (const bad of ['8613648091632', '+01234567', '+86', 13648091632, '', null]) {
    assert.throws(() => normalizePhone(bad), codeIs('invalid_params'), `reject phone ${bad}`);
  }

  assert.deepEqual(checkRenderedPhone('+8613648091632', '+86 136 4809 1632'), {
    ok: true, reason: 'match',
  });
  const prefixed = checkRenderedPhone('+8613648091632', '+220 8613648091632');
  assert.equal(prefixed.ok, false);
  assert.equal(prefixed.reason, 'prefixed');
  assert.equal(prefixed.extra, '220');
  assert.equal(checkRenderedPhone('+8613648091632', '+8613648091632+8613648091632').reason, 'prefixed');
  assert.equal(checkRenderedPhone('+8613648091632', '+86 136 4809 0000').reason, 'mismatch');
  assert.equal(checkRenderedPhone('', '+8613648091632').reason, 'empty_input');
  assert.equal(checkRenderedPhone('+8613648091632', '').reason, 'empty_rendered');
});

test('图片：https 或本地绝对路径，1–4 张，扩展名白名单', () => {
  assert.deepEqual(parseImageItem('https://img.example.com/a.jpg'), {
    kind: 'url', url: 'https://img.example.com/a.jpg',
  });
  assert.deepEqual(parseImageItem('/tmp/drafts/crv-core.jpg'), {
    kind: 'path', path: '/tmp/drafts/crv-core.jpg',
  });
  assert.throws(() => parseImageItem('http://img.example.com/a.jpg'), codeIs('url_not_allowed'));
  assert.throws(() => parseImageItem('https://user:pass@img.example.com/a.jpg'), codeIs('url_not_allowed'));
  assert.throws(() => parseImageItem('relative/a.jpg'), codeIs('invalid_params'));
  assert.throws(() => parseImageItem('/tmp/a.gif'), codeIs('invalid_params'));
  assert.throws(() => parseImageItem(''), codeIs('invalid_params'));

  assert.equal(normalizeParams(base, OPTS).imageUrls.length, 1);
  const four = Array.from({ length: IMAGE_MAX }, (_, i) => `https://img.example.com/${i}.jpg`);
  assert.equal(normalizeParams({ ...base, imageUrls: four }, OPTS).imageUrls.length, 4);
  assert.throws(() => normalizeParams({ ...base, imageUrls: [] }, OPTS), codeIs('invalid_params'));
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: [...four, 'https://img.example.com/4.jpg'] }, OPTS),
    codeIs('invalid_params'),
  );
});

test('normalizeParams：默认值 drive=left / condition=import / transmission=automatic / dryRun=true', () => {
  const normalized = normalizeParams(base, OPTS);
  assert.equal(normalized.site, 'cargambia');
  assert.equal(normalized.currency, 'GMD');
  assert.equal(normalized.price, 1097000);
  assert.equal(normalized.drive, 'left');
  assert.equal(normalized.condition, 'import');
  assert.equal(normalized.transmission, 'automatic');
  assert.equal(normalized.drivetrain, null);
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.accountRef, 'africar-cargambia');
  assert.equal(normalized.timeoutMs, 300000);
  assert.equal(normalized.vin, null);
  assert.equal(normalized.sourceUrl, null);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);
  assert.equal(normalized.cityKnown, true);
  assert.equal(normalized.contactName, 'SinoAutoCars');
  assert.equal(normalized.contactEmail, null);
  assert.ok(Array.isArray(normalized.bodyAliases));
  assert.ok(normalized.colorAliases.includes('branco'));
});

test('normalizeParams：站点决定默认 accountRef 与本币', () => {
  const munu = normalizeParams({ ...base, site: 'carmunu', price: 6014000, city: 'Brazzaville' }, OPTS);
  assert.equal(munu.currency, 'XAF');
  assert.equal(munu.accountRef, 'africar-carmunu');
  assert.equal(munu.config.lang, 'en');

  const isowo = normalizeParams({ ...base, site: 'carisowo', price: 8614000, city: 'Cotonou' }, OPTS);
  assert.equal(isowo.currency, 'XOF');
  assert.equal(isowo.accountRef, 'africar-carisowo');
  assert.equal(isowo.config.lang, 'fr');
});

test('normalizeParams：标题/正文/必填字段边界', () => {
  assert.equal(normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX) }, OPTS).title.length, TITLE_MAX);
  assert.throws(
    () => normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX + 1) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(() => normalizeParams({ ...base, title: '' }, OPTS), codeIs('invalid_params'));

  const longDescription = `${'d'.repeat(DESCRIPTION_MAX - 1)}\n`;
  assert.equal(normalizeParams({ ...base, description: longDescription }, OPTS).description.length, DESCRIPTION_MAX - 1);
  assert.throws(
    () => normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX + 1) }, OPTS),
    codeIs('invalid_params'),
  );
  // 正文保留换行（不是把全部空白压成一行）
  const multi = normalizeParams({ ...base, description: 'line one\nline two' }, OPTS);
  assert.ok(multi.description.includes('\nline two'));

  for (const key of ['make', 'model', 'bodyType', 'fuel', 'color', 'city', 'phone']) {
    const copy = { ...base };
    delete copy[key];
    assert.throws(() => normalizeParams(copy, OPTS), codeIs('invalid_params'), `missing ${key}`);
  }
});

test('normalizeParams：mileage 与 year 范围', () => {
  assert.equal(normalizeParams({ ...base, mileageKm: 0 }, OPTS).mileageKm, 0);
  assert.equal(normalizeParams({ ...base, mileageKm: '71440' }, OPTS).mileageKm, 71440);
  for (const mileageKm of [-1, 1000001, 1.5, 'abc', null]) {
    assert.throws(
      () => normalizeParams({ ...base, mileageKm }, OPTS),
      codeIs('invalid_params'),
      `reject mileage ${mileageKm}`,
    );
  }

  assert.equal(normalizeParams({ ...base, year: 1980 }, OPTS).year, 1980);
  assert.equal(normalizeParams({ ...base, year: 2027 }, OPTS).year, 2027);
  assert.equal(normalizeParams({ ...base, year: '2015' }, OPTS).year, 2015);
  for (const year of [1979, 2028, 2015.5, 'abc', null]) {
    assert.throws(() => normalizeParams({ ...base, year }, OPTS), codeIs('invalid_params'), `reject year ${year}`);
  }
});

test('normalizeParams：车况/变速箱/驱动别名与可选 drivetrain', () => {
  assert.equal(normalizeParams({ ...base, condition: 'Occasion' }, OPTS).condition, 'used');
  assert.equal(normalizeParams({ ...base, condition: 'Importation' }, OPTS).condition, 'import');
  assert.equal(normalizeParams({ ...base, transmission: 'mt' }, OPTS).transmission, 'manual');
  assert.equal(normalizeParams({ ...base, transmission: 'CVT' }, OPTS).transmission, 'automatic');
  assert.equal(normalizeParams({ ...base, drive: 'RHD' }, OPTS).drive, 'right');
  assert.equal(normalizeParams({ ...base, drivetrain: 'Four wheel drive' }, OPTS).drivetrain, 'awd');
  assert.equal(normalizeParams({ ...base, drivetrain: 'Dianteira' }, OPTS).drivetrain, 'fwd');
  assert.throws(() => normalizeParams({ ...base, condition: 'salvage' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, drivetrain: 'tank' }, OPTS), codeIs('invalid_params'));
});

test('normalizeParams：城市已知性、图片来源、vin、sourceUrl、超时与账号', () => {
  assert.equal(normalizeParams({ ...base, city: 'Serekunda' }, OPTS).cityKnown, true);
  const unknownCity = normalizeParams({ ...base, city: 'Atlantis' }, OPTS);
  assert.equal(unknownCity.cityKnown, false);
  assert.equal(unknownCity.city, 'Atlantis');

  assert.equal(
    normalizeParams({ ...base, imageUrls: ['/Users/x/drafts/crv-core.jpg'] }, OPTS).imageUrls[0].kind,
    'path',
  );
  assert.equal(normalizeParams({ ...base, vin: ' lvgcb1aa1rk123456 ' }, OPTS).vin, 'LVGCB1AA1RK123456');
  assert.equal(normalizeParams({ ...base, vin: '   ' }, OPTS).vin, null);
  assert.equal(
    normalizeParams({ ...base, sourceUrl: 'https://www.sinoautocars.com/vehicle/LVG123' }, OPTS).sourceUrl,
    'https://www.sinoautocars.com/vehicle/LVG123',
  );
  assert.throws(
    () => normalizeParams({ ...base, sourceUrl: 'javascript:alert(1)' }, OPTS),
    codeIs('invalid_params'),
  );

  assert.equal(normalizeParams({ ...base, accountRef: 'africar-alt' }, OPTS).accountRef, 'africar-alt');
  assert.throws(() => normalizeParams({ ...base, accountRef: '../evil' }, OPTS), codeIs('invalid_params'));
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }, OPTS).timeoutMs, 60000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9999999 }, OPTS).timeoutMs, 900000);
  assert.equal(normalizeParams({ ...base, profileDir: '/tmp/p' }, OPTS).profileDir, '/tmp/p');
  assert.throws(
    () => normalizeParams({ ...base, artifactDir: 'relative' }, OPTS),
    codeIs('invalid_params'),
  );
  assert.equal(normalizeParams({ ...base }, OPTS).leaveOpen, true);
  assert.equal(normalizeParams({ ...base, leaveOpen: false }, OPTS).leaveOpen, false);
  assert.throws(() => normalizeParams({ ...base, leaveOpen: 'false' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, dryRun: 'false' }, OPTS), codeIs('invalid_params'));
  assert.throws(
    () => normalizeParams({ ...base, contactEmail: 'not-an-email' }, OPTS),
    codeIs('invalid_params'),
  );
});

test('BRAND_FALLBACK_ALIASES：极氪在非洲站回退到 Zeekr / Geely', () => {
  const fallback = BRAND_FALLBACK_ALIASES['极氪'];
  assert.deepEqual(fallback, ['zeekr', 'geely']);
  const brands = [
    { value: '274', text: 'BYD' }, { value: '98', text: 'Geely' },
    { value: '352', text: 'MG' },
  ];
  const matched = fallback
    .map((alias) => matchOption(brands, [alias], { contains: false }))
    .find(Boolean);
  assert.equal(matched?.text, 'Geely');
});

test('MODEL_FALLBACK_ALIASES：极氪 9X 在缺车型的站点回退到 Geely Atlas', () => {
  const fallback = MODEL_FALLBACK_ALIASES['zeekr 9x 2026款'];
  assert.deepEqual(fallback, ['atlas']);
  const geelyModels = [
    { value: '1', text: 'Atlas' }, { value: '2', text: 'Emgrand 7' },
    { value: '3', text: 'Emgrand X7' }, { value: '4', text: 'GC9' },
  ];
  const matched = fallback
    .map((alias) => matchOption(geelyModels, [alias], { contains: false }))
    .find(Boolean);
  assert.equal(matched?.text, 'Atlas');
});

test('MODEL_FALLBACK_ALIASES：Tank 300 在缺车型的站点回退到同源越野车型', () => {
  const fallback = MODEL_FALLBACK_ALIASES['tank 300'];
  assert.ok(Array.isArray(fallback) && fallback.length > 0);
  const cargambiaGreatWall = [
    { value: '1', text: 'Coolbear' }, { value: '2', text: 'Hover' },
    { value: '3', text: 'Hover H3' }, { value: '4', text: 'Hover H5' },
    { value: '5', text: 'Hover H6' }, { value: '6', text: 'Wingle' },
  ];
  const matched = fallback
    .map((alias) => matchOption(cargambiaGreatWall, [alias], { contains: false }))
    .find(Boolean);
  assert.equal(matched?.text, 'Hover H5');
});
