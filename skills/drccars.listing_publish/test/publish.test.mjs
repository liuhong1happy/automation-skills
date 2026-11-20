import assert from 'node:assert/strict';
import test from 'node:test';

import {
  IMAGE_MAX,
  ParamError,
  buildListingResult,
  classifyDashboardState,
  classifySubmitOutcome,
  descriptionMentionsExw,
  extractListingId,
  fold,
  looseKey,
  matchNotice,
  normalizeBodyType,
  normalizeCity,
  normalizeCondition,
  normalizeCurrency,
  normalizeDocs,
  normalizeFeatures,
  normalizeFuel,
  normalizeMileage,
  normalizeParams,
  normalizePhone,
  normalizePrice,
  normalizeTransmission,
  normalizeYear,
  planFormSteps,
} from '../src/lib.mjs';
import { id, version } from '../src/skill.mjs';

const base = {
  title: 'Toyota Corolla 1.2T S-CVT Elite 2021 – 34 172 km – Blanche – LHD',
  description: 'Toyota Corolla 2021, 34 172 km, blanche. Voiture en Chine, EXW Chengdu. '
    + 'Fret et droits de douane à la charge de l’acheteur.',
  price: 10263,
  make: 'Toyota',
  model: 'Corolla',
  year: 2021,
  mileageKm: 34172,
  bodyType: 'Sedan',
  transmission: 'automatique',
  fuel: 'essence',
  city: 'Kinshasa',
  phone: '+86 136 4809 1632',
};

// 固定时间，避免年份上限随当前年份漂移（maxYear = 2027）。
const NOW = new Date('2026-06-01T00:00:00Z');
const OPTS = { now: NOW };
const codeIs = (code) => (error) => error.code === code;

test('identity: id and version match the package', () => {
  assert.equal(id, 'drccars.listing_publish');
  assert.equal(version, '0.1.0');
});

test('normalizeCurrency 只接受 USD / CDF，并识别 $ / FC / franc congolais', () => {
  assert.equal(normalizeCurrency('USD'), 'USD');
  assert.equal(normalizeCurrency('usd'), 'USD');
  assert.equal(normalizeCurrency('$'), 'USD');
  assert.equal(normalizeCurrency('Dollars'), 'USD');
  assert.equal(normalizeCurrency('CDF'), 'CDF');
  assert.equal(normalizeCurrency('fc'), 'CDF');
  assert.equal(normalizeCurrency('franc congolais'), 'CDF');

  for (const bad of ['EUR', '€', 'XAF', '', '   ', null]) {
    assert.throws(() => normalizeCurrency(bad), codeIs('invalid_params'), `currency ${bad}`);
  }
});

test('normalizePrice 归一整数金额与文本币种', () => {
  assert.deepEqual(normalizePrice(10263), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('10 263'), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('10,263'), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('10’263'), { amount: 10263, currency: 'USD' });
  // 法语千分位写法：10.263 = 10 263
  assert.deepEqual(normalizePrice('10.263'), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('USD 10,263'), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('$10,263'), { amount: 10263, currency: 'USD' });
  assert.deepEqual(normalizePrice('CDF 6 014 000'), { amount: 6014000, currency: 'CDF' });
  assert.deepEqual(normalizePrice('1.2m'), { amount: 1200000, currency: 'USD' });
  assert.deepEqual(normalizePrice(''), { amount: null, currency: null });
  assert.deepEqual(normalizePrice('prix sur demande'), { amount: null, currency: null });
  assert.deepEqual(normalizePrice(-1), { amount: null, currency: null });
});

test('normalizeCondition 接受 used/new 与法语 Occasion/Neuf', () => {
  assert.equal(normalizeCondition('used'), 'Occasion');
  assert.equal(normalizeCondition('occasion'), 'Occasion');
  assert.equal(normalizeCondition('Occasion'), 'Occasion');
  assert.equal(normalizeCondition('new'), 'Neuf');
  assert.equal(normalizeCondition('neuf'), 'Neuf');
  assert.equal(normalizeCondition('Neuve'), 'Neuf');
  assert.equal(normalizeCondition('brand new'), 'Neuf');
  for (const bad of ['excellent', 'used car', '', null]) {
    assert.throws(() => normalizeCondition(bad), codeIs('invalid_params'));
  }
});

test('normalizeTransmission 接受 automatique/manuelle 及英文别名', () => {
  assert.equal(normalizeTransmission('automatique'), 'Automatique');
  assert.equal(normalizeTransmission('automatic'), 'Automatique');
  assert.equal(normalizeTransmission('auto'), 'Automatique');
  assert.equal(normalizeTransmission('AT'), 'Automatique');
  assert.equal(normalizeTransmission('manuelle'), 'Manuelle');
  assert.equal(normalizeTransmission('manual'), 'Manuelle');
  assert.equal(normalizeTransmission('mécanique'), 'Manuelle');
  assert.equal(normalizeTransmission('mt'), 'Manuelle');
  assert.throws(() => normalizeTransmission('tiptronic'), codeIs('invalid_params'));
  assert.throws(() => normalizeTransmission('  '), codeIs('invalid_params'));
});

test('normalizeFuel 去重音：électrique/electric -> Électrique', () => {
  assert.equal(normalizeFuel('essence'), 'Essence');
  assert.equal(normalizeFuel('petrol'), 'Essence');
  assert.equal(normalizeFuel('diesel'), 'Diesel');
  assert.equal(normalizeFuel('gasoil'), 'Diesel');
  assert.equal(normalizeFuel('electrique'), 'Électrique');
  assert.equal(normalizeFuel('électrique'), 'Électrique');
  assert.equal(normalizeFuel('electric'), 'Électrique');
  assert.equal(normalizeFuel('EV'), 'Électrique');
  assert.equal(normalizeFuel('hybride'), 'Hybride');
  assert.equal(normalizeFuel('hybrid'), 'Hybride');
  assert.throws(() => normalizeFuel('gpl'), codeIs('invalid_params'));
});

test('normalizeCity 只接受刚果金八个城市，大小写/空白不敏感', () => {
  assert.equal(normalizeCity('kinshasa'), 'Kinshasa');
  assert.equal(normalizeCity('  LUBUMBASHI '), 'Lubumbashi');
  assert.equal(normalizeCity('Goma'), 'Goma');
  assert.equal(normalizeCity('kisangani'), 'Kisangani');
  assert.equal(normalizeCity('butembo'), 'Butembo');
  assert.equal(normalizeCity('uvira'), 'Uvira');
  // Brazzaville 是刚果布，不是 DRCCARS 的刚果金。
  for (const bad of ['Brazzaville', 'Pointe-Noire', 'Kinshasa, Gombe', '', null]) {
    assert.throws(() => normalizeCity(bad), codeIs('invalid_params'), `city ${bad}`);
  }
});

test('normalizeBodyType 常见别名归一到站点文案，未知值透传', () => {
  assert.equal(normalizeBodyType('berline'), 'Sedan');
  assert.equal(normalizeBodyType('saloon'), 'Sedan');
  assert.equal(normalizeBodyType('suv'), 'SUV');
  assert.equal(normalizeBodyType('4x4'), 'SUV');
  assert.equal(normalizeBodyType('Pickup'), 'Pick-up');
  assert.equal(normalizeBodyType('pick-up'), 'Pick-up');
  assert.equal(normalizeBodyType('coupe'), 'Coupé');
  assert.equal(normalizeBodyType('estate'), 'Break');
  assert.equal(normalizeBodyType('Limousine'), 'Limousine');
  assert.equal(normalizeBodyType(''), null);
  assert.equal(normalizeBodyType(null), null);
  assert.throws(() => normalizeBodyType('x'.repeat(41)), codeIs('invalid_params'));
});

test('normalizePhone 接受 +86 国际号码，也接受本地号码', () => {
  assert.equal(normalizePhone('+86 136 4809 1632'), '+8613648091632');
  assert.equal(normalizePhone('+86-136-4809-1632'), '+8613648091632');
  assert.equal(normalizePhone('0812345678'), '0812345678');
  for (const bad of ['123', 'abc', '', null, '+'.repeat(2)]) {
    assert.throws(() => normalizePhone(bad), codeIs('invalid_params'), `phone ${bad}`);
  }
});

test('normalizeYear / normalizeMileage 边界', () => {
  assert.equal(normalizeYear(1980, NOW), 1980);
  assert.equal(normalizeYear(2027, NOW), 2027);
  assert.equal(normalizeYear('2018', NOW), 2018);
  assert.equal(normalizeYear(undefined, NOW), null);
  assert.equal(normalizeYear(null, NOW), null);
  for (const bad of [1979, 2028, 2018.5, 'abc']) {
    assert.throws(() => normalizeYear(bad, NOW), codeIs('invalid_params'), `year ${bad}`);
  }

  assert.equal(normalizeMileage(34172), 34172);
  assert.equal(normalizeMileage('34 172'), 34172);
  assert.equal(normalizeMileage('34,172'), 34172);
  assert.equal(normalizeMileage(0), 0);
  assert.equal(normalizeMileage(undefined), null);
  for (const bad of [-1, 'abc', 2_000_001]) {
    assert.throws(() => normalizeMileage(bad), codeIs('invalid_params'), `mileage ${bad}`);
  }
});

test('normalizeParams 默认值：USD、Occasion、+86 电话、dryRun=true', () => {
  const normalized = normalizeParams(base, OPTS);
  assert.equal(normalized.title, base.title);
  assert.equal(normalized.description, base.description);
  assert.equal(normalized.price, 10263);
  assert.equal(normalized.currency, 'USD');
  assert.equal(normalized.condition, 'Occasion');
  assert.equal(normalized.transmission, 'Automatique');
  assert.equal(normalized.fuel, 'Essence');
  assert.equal(normalized.city, 'Kinshasa');
  assert.equal(normalized.phone, '+8613648091632');
  assert.equal(normalized.whatsapp, null);
  assert.equal(normalized.country, 'République démocratique du Congo');
  assert.equal(normalized.address, null);
  assert.deepEqual(normalized.images, []);
  assert.deepEqual(normalized.imageUrls, []);
  assert.deepEqual(normalized.features, []);
  assert.deepEqual(normalized.docs, []);
  assert.equal(normalized.dryRun, true);
  assert.equal(normalized.vin, null);
  assert.equal(normalized.sourceUrl, null);
  assert.equal(normalized.accountRef, 'drccars-main');
  assert.equal(normalized.timeoutMs, 300000);
  assert.equal(normalized.profileDir, null);
  assert.equal(normalized.artifactDir, null);
  assert.equal(normalized.descriptionWarnsExw, true);
});

test('normalizeParams 缺少必填字段会被拒绝', () => {
  for (const key of ['title', 'description', 'price', 'make', 'model', 'city']) {
    const copy = { ...base };
    delete copy[key];
    assert.throws(
      () => normalizeParams(copy, OPTS),
      codeIs('invalid_params'),
      `missing ${key} should be rejected`,
    );
  }
});

test('normalizeParams 价格必须为正，且文本币种不能和 currency 冲突', () => {
  assert.equal(normalizeParams({ ...base, price: '10 263' }, OPTS).price, 10263);
  assert.equal(normalizeParams({ ...base, price: 'CDF 6 014 000', currency: 'CDF' }, OPTS).price, 6014000);
  assert.throws(
    () => normalizeParams({ ...base, price: '$10,263', currency: 'CDF' }, OPTS),
    codeIs('invalid_params'),
  );
  for (const price of [0, -1, 'free', '', '0']) {
    assert.throws(
      () => normalizeParams({ ...base, price }, OPTS),
      codeIs('invalid_params'),
      `price ${price}`,
    );
  }
});

test('normalizeParams 标题/描述长度上限（法语长文）', () => {
  assert.equal(normalizeParams({ ...base, title: 'a'.repeat(120) }, OPTS).title.length, 120);
  assert.throws(
    () => normalizeParams({ ...base, title: 'a'.repeat(121) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(() => normalizeParams({ ...base, title: '   ' }, OPTS), codeIs('invalid_params'));
  assert.equal(
    normalizeParams({ ...base, description: 'd'.repeat(8000) }, OPTS).description.length,
    8000,
  );
  assert.throws(
    () => normalizeParams({ ...base, description: 'd'.repeat(8001) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.throws(() => normalizeParams({ ...base, description: 42 }, OPTS), codeIs('invalid_params'));
});

test('normalizeParams 图片：最多 4 张，imageUrls 必须 https，images 必须绝对路径', () => {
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
    () => normalizeParams({ ...base, images: ['relative/a.jpg'] }, OPTS),
    codeIs('invalid_params'),
  );
  // images + imageUrls 合并计算上限。
  assert.throws(
    () => normalizeParams({ ...base, images: ['/tmp/a.jpg', '/tmp/b.jpg'], imageUrls: urls(3) }, OPTS),
    codeIs('invalid_params'),
  );
  assert.equal(
    normalizeParams({ ...base, images: ['/tmp/a.jpg'], imageUrls: urls(3) }, OPTS).images.length,
    1,
  );
});

test('normalizeParams features/docs 别名归一，未知项透传', () => {
  const normalized = normalizeParams({
    ...base,
    features: ['sunroof', 'leather', 'AC', 'Toit panoramique', 'unknown-option'],
    docs: ['dgda', 'carte rose', 'controle technique'],
  }, OPTS);
  assert.deepEqual(normalized.features, [
    'Toit ouvrant',
    'Sièges en cuir',
    'Climatisation',
    'Toit panoramique',
    'unknown-option',
  ]);
  assert.deepEqual(normalized.docs, ['DGDA', 'Carte rose', 'Contrôle technique récent']);

  assert.equal(normalizeFeatures(undefined).length, 0);
  assert.equal(normalizeDocs(null).length, 0);
  assert.throws(() => normalizeParams({ ...base, features: 'sunroof' }, OPTS), codeIs('invalid_params'));
});

test('descriptionMentionsExw 只提示不自动改写文案', () => {
  assert.equal(descriptionMentionsExw('Voiture en Chine, EXW Chengdu.'), true);
  assert.equal(descriptionMentionsExw('Prix FOB Shanghai'), true);
  assert.equal(descriptionMentionsExw('Belle voiture, première main.'), false);
  // "machine" 不应被误判成 Chine。
  assert.equal(descriptionMentionsExw('La machine est propre.'), false);
  assert.equal(descriptionMentionsExw(null), false);
  assert.equal(
    normalizeParams({ ...base, description: 'Belle voiture à Kinshasa.' }, OPTS).descriptionWarnsExw,
    false,
  );
});

test('sourceUrl / vin / dryRun / accountRef / timeoutMs', () => {
  const source = 'https://www.sinoautocars.com/vehicle/LVG123';
  assert.equal(normalizeParams({ ...base, sourceUrl: source }, OPTS).sourceUrl, source);
  for (const bad of ['javascript:alert(1)', 'not a url', 42]) {
    assert.throws(
      () => normalizeParams({ ...base, sourceUrl: bad }, OPTS),
      codeIs('invalid_params'),
      `sourceUrl ${bad}`,
    );
  }

  assert.equal(normalizeParams({ ...base, vin: 'lvgcb1aa1rk123456' }, OPTS).vin, 'LVGCB1AA1RK123456');
  assert.equal(normalizeParams({ ...base, vin: '   ' }, OPTS).vin, null);
  assert.throws(() => normalizeParams({ ...base, dryRun: 'false' }, OPTS), codeIs('invalid_params'));
  assert.equal(normalizeParams({ ...base, dryRun: false }, OPTS).dryRun, false);
  assert.equal(normalizeParams({ ...base, accountRef: 'drccars-alt' }, OPTS).accountRef, 'drccars-alt');
  assert.equal(normalizeParams({ ...base, timeoutMs: 1 }, OPTS).timeoutMs, 5000);
  assert.equal(normalizeParams({ ...base, timeoutMs: 9_999_999 }, OPTS).timeoutMs, 900000);
  assert.equal(normalizeParams({ ...base, artifactDir: '/tmp/art' }, OPTS).artifactDir, '/tmp/art');
  assert.throws(
    () => normalizeParams({ ...base, artifactDir: 'relative' }, OPTS),
    codeIs('invalid_params'),
  );
});

test('planFormSteps 按 DRCCARS 表单顺序规划控件', () => {
  const normalized = normalizeParams({
    ...base,
    whatsapp: '+8613648091632',
    features: ['sunroof'],
    docs: ['dgda'],
  }, OPTS);
  const steps = planFormSteps(normalized);

  assert.deepEqual(steps.map((step) => step.field), [
    'adType',
    'images',
    'title',
    'description',
    'currency',
    'condition',
    'price',
    'year',
    'make',
    'model',
    'mileageKm',
    'bodyType',
    'transmission',
    'fuel',
    'features',
    'docs',
    'city',
    'country',
    'phone',
    'whatsapp',
    'address',
  ]);

  const byField = Object.fromEntries(steps.map((step) => [step.field, step]));
  assert.equal(byField.adType.strategy, 'click-text');
  assert.equal(byField.adType.text, 'À vendre');
  assert.equal(byField.images.strategy, 'file-input');
  assert.equal(byField.title.placeholder, 'e.g. 2020 Toyota Camry');
  assert.equal(byField.description.strategy, 'textarea');
  assert.equal(byField.make.fallbackOption, 'Autre');
  assert.equal(byField.model.placeholder, 'e.g. Camry');
  assert.equal(byField.country.strategy, 'label-or-unlabeled-text');
  assert.equal(byField.phone.placeholder, '+243812345678');
  assert.equal(byField.phone.index, 0);
  assert.equal(byField.whatsapp.index, 1);

  // <select> 的 DOM 顺序：Devise / État / Marque / Type / Transmission / Carburant / Ville
  assert.deepEqual(
    ['currency', 'condition', 'make', 'bodyType', 'transmission', 'fuel', 'city']
      .map((field) => byField[field].order),
    [0, 1, 2, 3, 4, 5, 6],
  );
  // input[type=number]：Réduction / Prix / Année / Kilométrage
  assert.equal(byField.price.index, 1);
  assert.equal(byField.year.index, 2);
  assert.equal(byField.mileageKm.index, 3);
});

test('planFormSteps 省略可选字段时不留空步骤', () => {
  const minimal = normalizeParams({
    title: 'Toyota Yaris 2019',
    description: 'Voiture en Chine, EXW.',
    price: 7000,
    make: 'Toyota',
    model: 'Yaris',
    city: 'Goma',
  }, OPTS);
  const fields = planFormSteps(minimal).map((step) => step.field);
  assert.deepEqual(fields, [
    'adType',
    'images',
    'title',
    'description',
    'currency',
    'condition',
    'price',
    'make',
    'model',
    'city',
    'country',
    'phone',
    'address',
  ]);
  // 默认电话 +86 也会被规划进表单。
  const phone = planFormSteps(minimal).find((step) => step.field === 'phone');
  assert.equal(phone.value, '+8613648091632');
});

test('classifyDashboardState 区分 login / loading / dashboard', () => {
  assert.equal(classifyDashboardState({ url: 'https://www.drccars.com/login', bodyText: '' }), 'login');
  assert.equal(classifyDashboardState({ url: 'https://www.drccars.com/dashboard', hasPasswordInput: true }), 'login');
  assert.equal(classifyDashboardState({
    url: 'https://www.drccars.com/dashboard/seller',
    bodyText: 'Chargement…',
  }), 'loading');
  assert.equal(classifyDashboardState({
    url: 'https://www.drccars.com/dashboard/seller',
    bodyText: 'Sinoautocars · Entreprise · Kinshasa · EN ATTENTE 1',
  }), 'dashboard');
  assert.equal(classifyDashboardState({
    url: 'https://www.drccars.com/',
    bodyText: 'Voitures à vendre en RDC',
  }), 'unknown');
});

test('classifySubmitOutcome：EN ATTENTE -> pending_review，公开页 -> published，其余 unknown', () => {
  assert.equal(classifySubmitOutcome({
    dashboardText: 'Sinoautocars · EN ATTENTE 1 · STOCK 0',
  }), 'pending_review');
  assert.equal(classifySubmitOutcome({
    dashboardText: 'Soumis pour validation',
  }), 'pending_review');
  assert.equal(classifySubmitOutcome({
    bodyText: 'Soumis pour validation / en attente de revue',
  }), 'pending_review');
  assert.equal(classifySubmitOutcome({
    dashboardText: 'STOCK EN LIGNE 1',
  }), 'published');
  assert.equal(classifySubmitOutcome({
    publicStatus: 200,
    publicText: 'Toyota Corolla 2021 · USD 10 263 · Kinshasa',
  }), 'published');
  assert.equal(classifySubmitOutcome({
    publicUrl: 'https://www.drccars.com/cars/0e802785-c144-4b87-bf01-8f6c617a7398',
    publicText: 'Toyota Corolla 2021 · 34 172 km · USD 10 263',
  }), 'published');
  // 审核前公开页 404 不能当成失败，也不能当成 published。
  assert.equal(classifySubmitOutcome({
    publicStatus: 404,
    publicText: 'Car not found',
  }), 'unknown');
  assert.equal(classifySubmitOutcome({
    restStatus: 201,
    restUrl: 'https://xyz.supabase.co/rest/v1/cars',
  }), 'pending_review');
  assert.equal(classifySubmitOutcome({}), 'unknown');
  assert.equal(classifySubmitOutcome(null), 'unknown');
});

test('extractListingId 从 URL / REST body / 卖家中心 HTML 提取 UUID', () => {
  const uuid = '0e802785-c144-4b87-bf01-8f6c617a7398';
  assert.equal(extractListingId(`https://www.drccars.com/cars/${uuid}`), uuid);
  assert.equal(extractListingId('', `[{"id":"${uuid.toUpperCase()}"}]`), uuid);
  assert.equal(extractListingId('no id here'), null);
  assert.equal(extractListingId(), null);
});

test('matchNotice 识别法语维护/限流页，不误伤正常文案', () => {
  assert.ok(matchNotice('Le site est en maintenance. Merci de revenir plus tard.'));
  assert.ok(matchNotice('Trop de demandes, veuillez réessayer plus tard.'));
  assert.ok(matchNotice('Service temporairement indisponible.'));
  assert.ok(matchNotice('Veuillez réessayer dans quelques instants.'));
  assert.ok(matchNotice('Vous avez atteint la limite d’annonces.'));

  assert.equal(matchNotice('Toyota Corolla 2021 · 34 172 km'), null);
  assert.equal(matchNotice("Publier l'annonce"), null);
  assert.equal(matchNotice('Soumis pour validation'), null);
  assert.equal(matchNotice('Car not found'), null);
  assert.equal(matchNotice(''), null);
  assert.equal(matchNotice(null), null);
});

test('fold / looseKey 处理法语重音与标点', () => {
  assert.equal(fold('Électrique'), 'electrique');
  assert.equal(fold('  Contrôle   technique '), 'controle technique');
  assert.equal(looseKey('Pick-up'), 'pickup');
  assert.equal(looseKey('Pickup'), 'pickup');
  assert.equal(looseKey('Coupé'), 'coupe');
});

test('buildListingResult 输出固定形状', () => {
  const dry = buildListingResult({
    dryRun: true,
    title: 'Toyota Corolla 2021',
    price: 10263,
    currency: 'USD',
    attachments: 4,
  });
  assert.deepEqual(Object.keys(dry), [
    'dryRun',
    'listingId',
    'listingUrl',
    'status',
    'title',
    'price',
    'currency',
    'attachments',
    'submittedAt',
  ]);
  assert.deepEqual(dry, {
    dryRun: true,
    listingId: null,
    listingUrl: null,
    status: null,
    title: 'Toyota Corolla 2021',
    price: 10263,
    currency: 'USD',
    attachments: 4,
    submittedAt: null,
  });

  const pending = buildListingResult({
    dryRun: false,
    listingId: '0e802785-c144-4b87-bf01-8f6c617a7398',
    listingUrl: null,
    status: 'pending_review',
    title: 'Toyota Corolla 2021',
    price: 10263,
    currency: 'USD',
    attachments: 4,
    submittedAt: '2026-11-21T10:00:00.000Z',
  });
  assert.equal(pending.status, 'pending_review');
  assert.equal(pending.listingUrl, null);
  assert.equal(pending.dryRun, false);

  const published = buildListingResult({
    dryRun: false,
    listingId: '0e802785-c144-4b87-bf01-8f6c617a7398',
    listingUrl: 'https://www.drccars.com/cars/0e802785-c144-4b87-bf01-8f6c617a7398',
    status: 'published',
    title: 'Toyota Corolla 2021',
    price: 10263,
    currency: 'USD',
    attachments: 4,
  });
  assert.equal(published.status, 'published');
  assert.equal(published.listingUrl.endsWith('/0e802785-c144-4b87-bf01-8f6c617a7398'), true);
});

test('ParamError 统一带 code，供调用层映射', () => {
  try {
    normalizeParams({ ...base, city: 'Brazzaville' }, OPTS);
    assert.fail('should throw');
  } catch (error) {
    assert.ok(error instanceof ParamError);
    assert.equal(error.code, 'invalid_params');
  }
});
