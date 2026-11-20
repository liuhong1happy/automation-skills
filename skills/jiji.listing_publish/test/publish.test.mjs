import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_CATEGORY,
  DESCRIPTION_MAX,
  IMAGE_MAX,
  IMAGE_MIN,
  ParamError,
  TITLE_MAX,
  YEAR_MIN,
  buildPage1Fields,
  buildPage2Fields,
  buildPublishResult,
  classifyJijiPage,
  imageCountGate,
  isAllowedJijiHost,
  isPostAdvertLabel,
  looksLikeSellChoiceDialog,
  matchRateLimitNotice,
  maxYear,
  normalizeCondition,
  normalizeParams,
  normalizePrice,
  normalizeTransmission,
  parseJijiUrl,
  selectNoticeText,
  summarizeWizardState,
  truncateDescription,
} from '../src/lib.mjs';
import { id, version } from '../src/skill.mjs';

const base = {
  title: 'Toyota Camry 2015',
  description: 'Clean Nigerian-used Camry, full service history.',
  price: 1250000,
  make: 'Toyota',
  model: 'Camry',
  year: 2015,
  color: 'Black',
  condition: 'Foreign Used',
  transmission: 'Automatic',
  phone: '08031234567',
  state: 'Lagos State',
  area: 'Ikeja',
};

// 固定时间，避免测试随当前年份漂移（maxYear = 2027）。
const NOW = new Date('2026-06-01T00:00:00Z');
const OPTS = { now: NOW };

const codeIs = (code) => (error) => error.code === code;

test('identity: id and version match the package', () => {
  assert.equal(id, 'jiji.listing_publish');
  assert.equal(version, '0.2.0');
});

test('parseJijiUrl 只放行 jiji.ng / www.jiji.ng', () => {
  for (const raw of ['https://jiji.ng/lagos/cars', 'http://www.jiji.ng/post-ad']) {
    assert.ok(parseJijiUrl(raw).hostname.endsWith('jiji.ng'));
  }

  const rejected = [
    'https://jiji.com.ng/cars',
    'https://evil.jiji.ng/cars',
    'https://sub.jiji.ng/cars',
    'https://jiji.ng.evil.example/cars',
    'ftp://jiji.ng/cars',
    'https://user:pass@jiji.ng/cars',
    'https://jiji.ng:8443/cars',
    'not a url',
    '',
    null,
  ];
  for (const raw of rejected) {
    assert.throws(
      () => parseJijiUrl(raw),
      (error) => error instanceof ParamError && error.code === 'url_not_allowed',
      `should reject ${raw}`,
    );
  }

  assert.equal(isAllowedJijiHost('www.JIJI.ng'), true);
  assert.equal(isAllowedJijiHost('jiji.ng.example.com'), false);
});

test('normalizePrice 归一价格与币种', () => {
  assert.deepEqual(normalizePrice('₦1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice(1250000), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('1.2m'), { amount: 1200000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('NGN 1,250,000'), { amount: 1250000, currency: 'NGN' });
  assert.deepEqual(normalizePrice('$12,000'), { amount: 12000, currency: 'USD' });
  assert.deepEqual(normalizePrice(''), { amount: null, currency: null });
  assert.deepEqual(normalizePrice('call for price'), { amount: null, currency: null });
  assert.deepEqual(normalizePrice(-1), { amount: null, currency: null });
});

test('normalizeParams 默认值：两页向导必填字段、category=cars、dryRun=true', () => {
  const normalized = normalizeParams(base, OPTS);

  assert.equal(normalized.title, base.title);
  assert.equal(normalized.description, base.description);
  assert.equal(normalized.descriptionTruncated, false);
  assert.equal(normalized.price, 1250000);
  assert.equal(normalized.currency, 'NGN');
  assert.equal(normalized.category, DEFAULT_CATEGORY);
  assert.equal(normalized.make, 'Toyota');
  assert.equal(normalized.model, 'Camry');
  assert.equal(normalized.year, 2015);
  assert.equal(normalized.color, 'Black');
  assert.equal(normalized.condition, 'Foreign Used');
  assert.equal(normalized.transmission, 'Automatic');
  assert.equal(normalized.phone, '08031234567');
  assert.equal(normalized.state, 'Lagos State');
  assert.equal(normalized.area, 'Ikeja');
  assert.deepEqual(normalized.imageUrls, []);
  // dryRun 允许少于 5 张，但要标记出来供执行层告警。
  assert.equal(normalized.imagesBelowPublishMinimum, true);
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.vin, null);
  assert.equal(normalized.accountRef, 'jiji-main');
  assert.equal(normalized.timeoutMs, 180000);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);
});

test('normalizeParams 缺少任一页 2 必填字段都会被拒绝', () => {
  for (const key of [
    'make',
    'model',
    'year',
    'color',
    'condition',
    'transmission',
    'phone',
    'state',
    'area',
  ]) {
    const copy = { ...base };
    delete copy[key];
    assert.throws(
      () => normalizeParams(copy, OPTS),
      codeIs('invalid_params'),
      `missing ${key} should be rejected`,
    );
  }
});

test('normalizeParams 标题/正文/州/区边界', () => {
  assert.equal(normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX) }, OPTS).title.length, TITLE_MAX);
  assert.throws(
    () => normalizeParams({ ...base, title: 'a'.repeat(TITLE_MAX + 1) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(() => normalizeParams({ ...base, title: '' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, title: '   ' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, title: 123 }, OPTS), codeIs('invalid_params'));

  assert.equal(
    normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX) }, OPTS).description.length,
    DESCRIPTION_MAX,
  );
  assert.throws(() => normalizeParams({ ...base, description: '' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, description: 42 }, OPTS), codeIs('invalid_params'));

  assert.throws(() => normalizeParams({ ...base, state: '' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, state: '   ' }, OPTS), codeIs('invalid_params'));
  assert.throws(() => normalizeParams({ ...base, area: '' }, OPTS), codeIs('invalid_params'));
  assert.throws(
    () => normalizeParams({ ...base, area: 'a'.repeat(81) }, OPTS),
    codeIs('invalid_params'),
  );
});

test('normalizeParams 价格必须是正的 NGN', () => {
  assert.equal(normalizeParams({ ...base, price: '₦1,250,000' }, OPTS).price, 1250000);
  assert.equal(normalizeParams({ ...base, price: '1.2m' }, OPTS).price, 1200000);
  assert.equal(normalizeParams({ ...base, price: '1250000' }, OPTS).price, 1250000);

  for (const price of [0, -1, 'free', '', '$100', '0']) {
    assert.throws(
      () => normalizeParams({ ...base, price }, OPTS),
      codeIs('invalid_params'),
      `should reject price ${price}`,
    );
  }
});

test('normalizeParams make/model/color 非空且有长度上限', () => {
  assert.equal(normalizeParams({ ...base, make: ' Toyota ' }, OPTS).make, 'Toyota');
  for (const key of ['make', 'model', 'color']) {
    assert.throws(
      () => normalizeParams({ ...base, [key]: '   ' }, OPTS),
      codeIs('invalid_params'),
      `${key} blank should be rejected`,
    );
    assert.throws(
      () => normalizeParams({ ...base, [key]: 'x'.repeat(61) }, OPTS),
      codeIs('invalid_params'),
      `${key} too long should be rejected`,
    );
  }
});

test('normalizeParams year 限定 1980..当前年份+1', () => {
  assert.equal(maxYear(NOW), 2027);
  assert.equal(normalizeParams({ ...base, year: YEAR_MIN }, OPTS).year, YEAR_MIN);
  assert.equal(normalizeParams({ ...base, year: maxYear(NOW) }, OPTS).year, maxYear(NOW));
  assert.equal(normalizeParams({ ...base, year: '2018' }, OPTS).year, 2018);

  for (const year of [YEAR_MIN - 1, maxYear(NOW) + 1, 2018.5, 'abc', null, undefined]) {
    assert.throws(
      () => normalizeParams({ ...base, year }, OPTS),
      codeIs('invalid_params'),
      `should reject year ${year}`,
    );
  }
});

test('normalizeParams phone 只收尼日利亚本地 0 + 10 位', () => {
  assert.equal(normalizeParams({ ...base, phone: '08031234567' }, OPTS).phone, '08031234567');
  assert.equal(normalizeParams({ ...base, phone: ' 09012345678 ' }, OPTS).phone, '09012345678');

  for (const phone of [
    '+2348031234567',
    '2348031234567',
    '0803123456',
    '080312345678',
    '0803 123 4567',
    '8031234567',
    '',
    null,
    8031234567,
  ]) {
    assert.throws(
      () => normalizeParams({ ...base, phone }, OPTS),
      codeIs('invalid_params'),
      `should reject phone ${phone}`,
    );
  }
});

test('condition/transmission 别名归一到站点枚举文案', () => {
  assert.equal(normalizeCondition('foreign used'), 'Foreign Used');
  assert.equal(normalizeCondition('Brand New'), 'Brand New');
  assert.equal(normalizeCondition('new'), 'Brand New');
  assert.equal(normalizeCondition('locally used'), 'Nigerian Used');
  assert.equal(normalizeCondition('salvage'), 'Salvaged');
  assert.throws(() => normalizeCondition('excellent'), codeIs('invalid_params'));
  assert.throws(() => normalizeCondition('  '), codeIs('invalid_params'));

  assert.equal(normalizeTransmission('auto'), 'Automatic');
  assert.equal(normalizeTransmission('AT'), 'Automatic');
  assert.equal(normalizeTransmission('mt'), 'Manual');
  assert.equal(normalizeTransmission('CVT'), 'CVT');
  assert.throws(() => normalizeTransmission('tiptronic'), codeIs('invalid_params'));

  assert.equal(normalizeParams({ ...base, condition: 'brand new' }, OPTS).condition, 'Brand New');
  assert.equal(normalizeParams({ ...base, transmission: 'mt' }, OPTS).transmission, 'Manual');
});

test('description 超过 350 自动截断并标记', () => {
  assert.equal(truncateDescription('a'.repeat(400)).length, DESCRIPTION_MAX);
  assert.equal(truncateDescription('  hello  '), 'hello');
  assert.equal(truncateDescription(null), '');

  const long = normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX + 50) }, OPTS);
  assert.equal(long.description.length, DESCRIPTION_MAX);
  assert.equal(long.descriptionTruncated, true);

  const exact = normalizeParams({ ...base, description: 'd'.repeat(DESCRIPTION_MAX) }, OPTS);
  assert.equal(exact.description.length, DESCRIPTION_MAX);
  assert.equal(exact.descriptionTruncated, false);
});

test('normalizeParams 图片、dryRun、vin、category、路径与超时', () => {
  const urls = (count) => Array.from(
    { length: count },
    (_, index) => `https://img.example.com/${index}.jpg`,
  );

  assert.equal(normalizeParams({ ...base, imageUrls: urls(IMAGE_MAX) }, OPTS).imageUrls.length, IMAGE_MAX);
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: urls(IMAGE_MAX + 1) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: ['http://img.example.com/1.jpg'] }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: ['https://user:pass@img.example.com/1.jpg'] }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(
    () => normalizeParams({ ...base, imageUrls: 'https://img.example.com/1.jpg' }, OPTS),
    codeIs('invalid_params'),
  );

  // dryRun 预览允许不足 5 张，但会标记；真实发布必须 5–20 张。
  assert.equal(normalizeParams({ ...base, imageUrls: [] }, OPTS).imagesBelowPublishMinimum, true);
  assert.equal(
    normalizeParams({ ...base, imageUrls: urls(IMAGE_MIN) }, OPTS).imagesBelowPublishMinimum,
    false,
  );
  for (const count of [0, 1, IMAGE_MIN - 1]) {
    assert.throws(
      () => normalizeParams({ ...base, dryRun: false, imageUrls: urls(count) }, OPTS),
      codeIs('invalid_params'),
      `dryRun=false with ${count} image(s) should be rejected`,
    );
  }
  const publish = normalizeParams({ ...base, dryRun: false, imageUrls: urls(IMAGE_MIN) }, OPTS);
  assert.equal(publish.dryRun, false);
  assert.equal(publish.imagesBelowPublishMinimum, false);

  assert.throws(
    () => normalizeParams({ ...base, dryRun: 'false' }, OPTS),
    codeIs('invalid_params'),
  );

  assert.equal(normalizeParams({ ...base, vin: 'lvgcb1aa1rk123456' }, OPTS).vin, 'LVGCB1AA1RK123456');
  assert.equal(normalizeParams({ ...base, vin: '   ' }, OPTS).vin, null);

  assert.equal(normalizeParams({ ...base, category: 'cars' }, OPTS).category, 'cars');
  assert.equal(normalizeParams({ ...base, category: 'Cars' }, OPTS).category, 'Cars');
  assert.throws(() => normalizeParams({ ...base, category: '' }, OPTS), codeIs('invalid_params'));

  assert.equal(normalizeParams({ ...base, accountRef: 'jiji-alt' }, OPTS).accountRef, 'jiji-alt');
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }, OPTS).timeoutMs, 5000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9999999 }, OPTS).timeoutMs, 600000);
  assert.equal(normalizeParams({ ...base, profileDir: '/tmp/jiji' }, OPTS).profileDir, '/tmp/jiji');
  assert.equal(normalizeParams({ ...base, artifactDir: '/tmp/art' }, OPTS).artifactDir, '/tmp/art');
  assert.throws(
    () => normalizeParams({ ...base, artifactDir: 'relative' }, OPTS),
    codeIs('invalid_params'),
  );
});

test('classifyJijiPage 按 DOM 信号判断向导步骤', () => {
  assert.equal(classifyJijiPage({ hasLoginPassword: true }), 'login');
  assert.equal(classifyJijiPage({ loginPath: true, hasMake: true }), 'login');
  assert.equal(classifyJijiPage({ hasPostAdvertDialog: true, hasMake: true }), 'sell_choice');
  assert.equal(classifyJijiPage({ hasPostAdvertDialog: true, hasFileInput: true }), 'sell_choice');
  assert.equal(classifyJijiPage({ hasMake: true }), 'page2');
  assert.equal(classifyJijiPage({ hasModel: true }), 'page2');
  assert.equal(classifyJijiPage({ hasYear: true }), 'page2');
  assert.equal(classifyJijiPage({ hasCondition: true }), 'page2');
  assert.equal(classifyJijiPage({ hasTransmission: true }), 'page2');
  assert.equal(classifyJijiPage({ hasFileInput: true }), 'page1');
  assert.equal(classifyJijiPage({ hasState: true, hasArea: true }), 'page1');
  assert.equal(classifyJijiPage({ listingPath: true }), 'listing');
  assert.equal(classifyJijiPage({}), 'unknown');
  assert.equal(classifyJijiPage(null), 'unknown');
});

test('summarizeWizardState 给出步骤、路径与命中的字段', () => {
  assert.equal(
    summarizeWizardState({ path: '/add-free-ad.html', hasFileInput: true, hasState: true }),
    'page1 @ /add-free-ad.html [hasFileInput,hasState]',
  );
  assert.equal(summarizeWizardState({}), 'unknown @ ? [no-fields]');
  assert.equal(
    summarizeWizardState({ path: '/step2', hasMake: true, hasYear: true }),
    'page2 @ /step2 [hasMake,hasYear]',
  );
});

test('buildPage1Fields 映射类目/州/区/图片数量', () => {
  assert.deepEqual(
    buildPage1Fields({
      category: 'cars',
      state: 'Lagos State',
      area: 'Ikeja',
      imageUrls: ['https://img.example.com/1.jpg', 'https://img.example.com/2.jpg'],
    }),
    {
      category: 'Cars',
      state: 'Lagos State',
      area: 'Ikeja',
      images: 2,
    },
  );
  assert.deepEqual(buildPage1Fields({ category: 'SUV' }), {
    category: 'SUV',
    state: undefined,
    area: undefined,
    images: 0,
  });
});

test('buildPage2Fields 映射第 2 页字段（year/price 转字符串、描述截断）', () => {
  const fields = buildPage2Fields({
    make: 'Toyota',
    model: 'Highlander',
    year: 2018,
    color: 'White',
    condition: 'Foreign Used',
    transmission: 'Automatic',
    phone: '08031234567',
    description: 'x'.repeat(DESCRIPTION_MAX + 20),
    price: 12000000,
  });
  assert.deepEqual(fields, {
    make: 'Toyota',
    model: 'Highlander',
    year: '2018',
    color: 'White',
    condition: 'Foreign Used',
    transmission: 'Automatic',
    phone: '08031234567',
    description: 'x'.repeat(DESCRIPTION_MAX),
    price: '12000000',
  });
});

test('sourceUrl is recorded and must be http(s)', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.equal(normalizeParams({ ...base, sourceUrl: source }, OPTS).sourceUrl, source);
  assert.equal(normalizeParams(base, OPTS).sourceUrl, null);
  for (const bad of ['javascript:alert(1)', 'not a url', 42]) {
    assert.throws(
      () => normalizeParams({ ...base, sourceUrl: bad }, OPTS),
      codeIs('invalid_params'),
      `should reject sourceUrl ${bad}`,
    );
  }
});

test('buildPublishResult 输出形状', () => {
  const dry = buildPublishResult(true);
  assert.deepEqual(Object.keys(dry), ['site', 'dryRun']);
  assert.deepEqual(dry, { site: 'jiji.ng', dryRun: true });

  const published = buildPublishResult(false, 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789');
  assert.deepEqual(Object.keys(published), ['site', 'dryRun', 'listingUrl']);
  assert.deepEqual(published, {
    site: 'jiji.ng',
    dryRun: false,
    listingUrl: 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789',
  });

  assert.deepEqual(buildPublishResult(false), {
    site: 'jiji.ng',
    dryRun: false,
    listingUrl: null,
  });
});

test('buildPublishResult echoes sourceUrl without using it as listingUrl', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.deepEqual(buildPublishResult(true, undefined, source), {
    site: 'jiji.ng',
    dryRun: true,
    sourceUrl: source,
  });
  const published = buildPublishResult(false, 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789', source);
  assert.equal(published.listingUrl, 'https://jiji.ng/lagos/cars/toyota-camry-2015-123456789');
  assert.equal(published.sourceUrl, source);
  assert.equal('sourceUrl' in buildPublishResult(true), false);
});

test('matchRateLimitNotice detects quota/throttle/maintenance copy', () => {
  assert.ok(matchRateLimitNotice("You've reached the limit of free ads in Cars."));
  assert.ok(matchRateLimitNotice('Too many requests, please try again later.'));
  assert.ok(matchRateLimitNotice('The site is temporarily unavailable.'));
  assert.ok(matchRateLimitNotice('We are down for maintenance.'));
  assert.ok(matchRateLimitNotice('请求过于频繁'));
  assert.equal(matchRateLimitNotice('Post Ad'), null);
  assert.equal(matchRateLimitNotice('Toyota Camry 2015'), null);
  assert.equal(matchRateLimitNotice(''), null);
  assert.equal(matchRateLimitNotice(null), null);
});

test('selectNoticeText: normal UGC body is ignored, real error container is used', () => {
  const ugc = selectNoticeText({
    alertText: '',
    bodyText: 'Toyota Camry. Please try again later. This group is temporarily unavailable.',
    hasFormFields: true,
  });
  assert.equal(ugc, '');
  assert.equal(matchRateLimitNotice(ugc), null);

  const alerted = selectNoticeText({
    alertText: 'Too many requests. Please try again later.',
    bodyText: '',
    hasFormFields: true,
  });
  assert.equal(alerted, 'Too many requests. Please try again later.');
  assert.ok(matchRateLimitNotice(alerted));

  // 没有表单字段的全页提示页才允许用 body。
  assert.ok(matchRateLimitNotice(selectNoticeText({
    alertText: '',
    bodyText: 'The site is temporarily unavailable.',
    hasFormFields: false,
  })));
});

test('imageCountGate: real publish requires 5, dryRun only warns', () => {
  assert.deepEqual(imageCountGate({ attached: 4, required: IMAGE_MIN, dryRun: false }), {
    ok: false,
    warning: true,
    attached: 4,
    required: IMAGE_MIN,
  });
  assert.deepEqual(imageCountGate({ attached: 5, required: IMAGE_MIN, dryRun: false }), {
    ok: true,
    warning: false,
    attached: 5,
    required: IMAGE_MIN,
  });
  assert.deepEqual(imageCountGate({ attached: 0, required: IMAGE_MIN, dryRun: true }), {
    ok: true,
    warning: true,
    attached: 0,
    required: IMAGE_MIN,
  });
  assert.equal(imageCountGate({ attached: '5', required: IMAGE_MIN, dryRun: false }).ok, true);
});

test('imageUrls are deduplicated so duplicates do not satisfy the 5-photo gate', () => {
  const five = Array.from({ length: IMAGE_MIN }, (_, index) => `https://img.example.com/${index}.jpg`);
  assert.equal(normalizeParams({ ...base, dryRun: false, imageUrls: five }).imageUrls.length, IMAGE_MIN);
  const duplicate = Array(IMAGE_MIN).fill('https://img.example.com/same.jpg');
  assert.throws(
    () => normalizeParams({ ...base, dryRun: false, imageUrls: duplicate }),
    codeIs('invalid_params'),
  );
});

test('sell-choice dialog: shared label matcher accepts Post Ad and heading changes', () => {
  assert.equal(isPostAdvertLabel('Post Ad'), true);
  assert.equal(isPostAdvertLabel(' post  advert '), true);
  assert.equal(isPostAdvertLabel('Sell and get paid instantly'), false);
  assert.equal(
    looksLikeSellChoiceDialog({
      headingText: 'Choose, how to sell your car',
      buttonLabels: ['Sell and get paid instantly', 'Post Ad'],
    }),
    true,
  );
  // 标题文案改版，但两个选项里一个是收车服务，仍识别。
  assert.equal(
    looksLikeSellChoiceDialog({
      headingText: 'How do you want to proceed?',
      buttonLabels: ['Sell and get paid instantly', 'Post advert'],
    }),
    true,
  );
  assert.equal(
    looksLikeSellChoiceDialog({ headingText: 'Preview', buttonLabels: ['Post Ad'] }),
    false,
  );
  assert.equal(
    looksLikeSellChoiceDialog({ headingText: 'Choose', buttonLabels: ['Cancel'] }),
    false,
  );
});

test('buildPublishResult carries descriptionTruncated only when true', () => {
  assert.equal('descriptionTruncated' in buildPublishResult(true), false);
  assert.equal(
    buildPublishResult(true, undefined, undefined, true).descriptionTruncated,
    true,
  );
  assert.equal(
    'descriptionTruncated' in buildPublishResult(true, undefined, undefined, false),
    false,
  );
});
