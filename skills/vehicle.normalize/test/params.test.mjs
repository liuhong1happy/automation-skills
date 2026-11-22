import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  InputError,
  KM_PER_MILE,
  MAX_YEAR,
  MIN_YEAR,
  canonicalBrand,
  canonicalMileage,
  canonicalModel,
  currencyExponent,
  currencyFromText,
  formatMoney,
  normalizeCurrency,
  normalizeParams,
  normalizeText,
  normalizeVehicle,
  parseAmount,
  parseMileage,
  parseYear,
} from '../src/params.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(
  readFileSync(path.join(here, 'fixtures', 'messy-listings.json'), 'utf8'),
);

function fixture(name) {
  const entry = fixtures.find((item) => item.name === name);
  assert.ok(entry, `missing fixture ${name}`);
  return entry.input;
}

function expectInputError(fn) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof InputError, `expected InputError, got ${error?.name}`);
    assert.equal(error.code, 'invalid_params');
    return true;
  });
}

test('normalizeText：en/em dash、不换行空格、连续空白都归一', () => {
  assert.equal(normalizeText('CR–V'), 'CR-V');
  assert.equal(normalizeText('CR—V'), 'CR-V');
  assert.equal(normalizeText('CR−V'), 'CR-V');
  assert.equal(normalizeText('  Toyota   Corolla '), 'Toyota Corolla');
});

test('canonicalBrand：别名与大小写归一，保留品牌规范写法', () => {
  assert.equal(canonicalBrand('TOYOTA'), 'Toyota');
  assert.equal(canonicalBrand(' merc '), 'Mercedes-Benz');
  assert.equal(canonicalBrand('vw'), 'Volkswagen');
  assert.equal(canonicalBrand('byd'), 'BYD');
  assert.equal(canonicalBrand('range rover'), 'Land Rover');
  assert.equal(canonicalBrand('some-unknown'), 'Some-Unknown');
  assert.equal(canonicalBrand('   '), null);
});

test('canonicalModel：dash 与空白归一，保留 CR-V 写法', () => {
  assert.equal(canonicalModel('CR–V'), 'CR-V');
  assert.equal(canonicalModel('  Song   Plus '), 'Song Plus');
  assert.equal(canonicalModel('C R - V'), 'C R-V');
  assert.equal(canonicalModel(''), null);
});

test('parseYear：支持数字与文本，越界返回 null', () => {
  assert.equal(parseYear(2021), 2021);
  assert.equal(parseYear('2021'), 2021);
  assert.equal(parseYear('2019/2020'), 2019);
  assert.equal(parseYear('2021年'), 2021);
  assert.equal(parseYear(1800), null);
  assert.equal(parseYear(MAX_YEAR + 1), null);
  assert.equal(parseYear('not a year'), null);
  assert.equal(parseYear(2000.5), null);
});

test('normalizeCurrency / currencyFromText：符号、代码与歧义处理', () => {
  assert.equal(normalizeCurrency('usd'), 'USD');
  assert.equal(normalizeCurrency('₦'), 'NGN');
  assert.equal(normalizeCurrency('￥'), 'CNY');
  assert.equal(normalizeCurrency('FCFA'), 'XOF');
  assert.equal(normalizeCurrency('ZZZ'), 'ZZZ');
  assert.equal(normalizeCurrency('dollars'), null);
  assert.equal(currencyFromText('USD 12,800'), 'USD');
  assert.equal(currencyFromText('₦ 8,500,000'), 'NGN');
  assert.equal(currencyFromText('R$ 50,000'), 'BRL');
  assert.equal(currencyFromText('US$ 12,800'), 'USD');
  assert.equal(currencyFromText('12,800'), null);
});

test('currencyExponent / formatMoney：小数位与千分位不依赖 locale', () => {
  assert.equal(currencyExponent('USD'), 2);
  assert.equal(currencyExponent('XOF'), 0);
  assert.equal(currencyExponent('KWD'), 3);
  assert.equal(currencyExponent('ZZZ'), 2);
  assert.equal(formatMoney(12800, 'USD'), 'USD 12,800.00');
  assert.equal(formatMoney(8500000, 'XOF'), 'XOF 8,500,000');
  assert.equal(formatMoney(1234.5, 'KWD'), 'KWD 1,234.500');
});

test('parseAmount：千分位、欧洲式小数、k/m 后缀', () => {
  assert.equal(parseAmount(12800), 12800);
  assert.equal(parseAmount('12,800'), 12800);
  assert.equal(parseAmount('12,800.50'), 12800.5);
  assert.equal(parseAmount('12.800,50'), 12800.5);
  assert.equal(parseAmount('12.800'), 12800);
  assert.equal(parseAmount('12.8'), 12.8);
  assert.equal(parseAmount('12.5k'), 12500);
  assert.equal(parseAmount('8m'), 8_000_000);
  assert.equal(parseAmount('USD 12,800'), 12800);
  expectInputError(() => parseAmount(''));
  expectInputError(() => parseAmount('abc'));
  expectInputError(() => parseAmount(-1));
});

test('parseMileage：km / miles / 万公里 / k 后缀', () => {
  assert.deepEqual(parseMileage(71440, 'km'), { value: 71440, unit: 'km' });
  assert.deepEqual(parseMileage('71,440 km'), { value: 71440, unit: 'km' });
  assert.deepEqual(parseMileage('44,000 miles'), { value: 44000, unit: 'mi' });
  assert.deepEqual(parseMileage('4.5万公里'), { value: 45000, unit: 'km' });
  assert.deepEqual(parseMileage('71k km'), { value: 71000, unit: 'km' });
  expectInputError(() => parseMileage(''));
  expectInputError(() => parseMileage(-5));
});

test('parseMileage：无空格后缀 70,000mi 也能识别单位', () => {
  assert.deepEqual(parseMileage('70,000mi'), { value: 70000, unit: 'mi' });
});

test('canonicalMileage：km 与 miles 两个口径都取整', () => {
  const km = canonicalMileage({ value: 71440, unit: 'km' });
  assert.deepEqual(km, {
    value: 71440,
    unit: 'km',
    km: 71440,
    miles: Math.round(71440 / KM_PER_MILE),
  });
  const miles = canonicalMileage({ value: 44000, unit: 'mi' });
  assert.deepEqual(miles, {
    value: 44000,
    unit: 'mi',
    km: Math.round(44000 * KM_PER_MILE),
    miles: 44000,
  });
});

test('normalizeVehicle：美规 Toyota 完整归一', () => {
  const result = normalizeVehicle(fixture('us-toyota'));
  assert.equal(result.ok, true);
  assert.equal(result.vehicle.brand, 'Toyota');
  assert.equal(result.vehicle.model, 'Corolla');
  assert.equal(result.vehicle.year, 2021);
  assert.deepEqual(result.vehicle.price, {
    amount: 12800,
    currency: 'USD',
    exponent: 2,
    minor: 1280000,
    text: 'USD 12,800.00',
  });
  assert.equal(result.vehicle.mileage.km, 71440);
  assert.equal(result.vehicle.mileage.unit, 'km');
  assert.equal(result.vehicle.transmission, 'automatic');
  assert.equal(result.vehicle.fuelType, 'petrol');
  assert.equal(result.vehicle.bodyType, 'sedan');
  assert.equal(result.vehicle.condition, 'used');
  assert.equal(result.vehicle.vin, 'LVGBE40K8MG123456');
  assert.equal(result.vehicle.title, '2021 Toyota Corolla');
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.warnings, []);
});

test('normalizeVehicle：尼日利亚 NGN + CR–V + tokunbo + 葡语颜色', () => {
  const result = normalizeVehicle(fixture('ngn-honda'));
  assert.equal(result.vehicle.brand, 'Honda');
  assert.equal(result.vehicle.model, 'CR-V');
  assert.equal(result.vehicle.year, 2019);
  assert.equal(result.vehicle.price.currency, 'NGN');
  assert.equal(result.vehicle.price.amount, 8_500_000);
  assert.equal(result.vehicle.mileage.unit, 'mi');
  assert.equal(result.vehicle.mileage.miles, 44000);
  assert.equal(result.vehicle.transmission, 'cvt');
  assert.equal(result.vehicle.bodyType, 'suv');
  assert.equal(result.vehicle.condition, 'used');
  assert.equal(result.vehicle.color, 'white');
});

test('normalizeVehicle：中文单位与 12.5万 价格', () => {
  const result = normalizeVehicle(fixture('china-mileage'));
  assert.equal(result.vehicle.brand, 'BYD');
  assert.equal(result.vehicle.model, 'song plus');
  assert.equal(result.vehicle.price.amount, 125000);
  assert.equal(result.vehicle.price.currency, 'CNY');
  assert.equal(result.vehicle.mileage.km, 45000);
  assert.equal(result.vehicle.transmission, 'automatic');
  assert.equal(result.vehicle.fuelType, 'hybrid');
  assert.equal(result.vehicle.drivetrain, 'fwd');
});

test('normalizeVehicle：缺字段返回 null + missing，不抛错', () => {
  const result = normalizeVehicle(fixture('missing-fields'));
  assert.equal(result.vehicle.brand, 'Kia');
  assert.equal(result.vehicle.model, null);
  assert.equal(result.vehicle.price, null);
  assert.ok(result.missing.includes('model'));
  assert.ok(result.missing.includes('year'));
  assert.ok(result.missing.includes('price'));
  assert.ok(result.missing.includes('mileage'));
});

test('normalizeVehicle：未知枚举值记 warning 并置 null', () => {
  const result = normalizeVehicle({
    brand: 'Toyota',
    model: 'Hilux',
    transmission: 'rocket',
    fuelType: 'wood',
  });
  assert.equal(result.vehicle.transmission, null);
  assert.equal(result.vehicle.fuelType, null);
  assert.ok(result.warnings.some((w) => w.code === 'unknown_transmission'));
  assert.ok(result.warnings.some((w) => w.code === 'unknown_fuelType'));
});

test('normalizeVehicle：无法解析的价格/里程/年份记 warning 而不是抛错', () => {
  const result = normalizeVehicle({
    brand: 'Toyota',
    model: 'Hilux',
    price: 'call me',
    mileage: 'unknown',
    year: '18',
  });
  assert.equal(result.vehicle.price, null);
  assert.equal(result.vehicle.mileage, null);
  assert.equal(result.vehicle.year, null);
  assert.ok(result.warnings.some((w) => w.code === 'unparseable_price'));
  assert.ok(result.warnings.some((w) => w.code === 'unparseable_mileage'));
  assert.ok(result.warnings.some((w) => w.code === 'unparseable_year'));
});

test('normalizeVehicle：完全不可识别的输入抛 invalid_params', () => {
  expectInputError(() => normalizeVehicle({}));
  expectInputError(() => normalizeVehicle({ foo: 'bar' }));
  expectInputError(() => normalizeVehicle(null));
  expectInputError(() => normalizeVehicle([]));
});

test('normalizeVehicle：只给 color/trim/condition/drivetrain/km/miles 也算可识别字段', () => {
  const color = normalizeVehicle({ color: 'white' });
  assert.equal(color.vehicle.color, 'white');
  assert.deepEqual(color.missing, ['brand', 'model', 'year', 'price', 'mileage']);

  const trim = normalizeVehicle({ trim: 'LE' });
  assert.equal(trim.vehicle.trim, 'LE');

  const condition = normalizeVehicle({ condition: 'used' });
  assert.equal(condition.vehicle.condition, 'used');

  const drivetrain = normalizeVehicle({ drivetrain: 'awd' });
  assert.equal(drivetrain.vehicle.drivetrain, 'awd');

  const km = normalizeVehicle({ km: 45000 });
  assert.equal(km.vehicle.mileage.km, 45000);
  assert.equal(km.vehicle.mileage.unit, 'km');

  const miles = normalizeVehicle({ miles: 30000 });
  assert.equal(miles.vehicle.mileage.miles, 30000);
  assert.equal(miles.vehicle.mileage.unit, 'mi');
});

test('normalizeVehicle：币种换算只用显式 exchangeRates', () => {
  const input = fixture('us-toyota');
  const result = normalizeVehicle(input, {
    targetCurrency: 'NGN',
    exchangeRates: { base: 'USD', rates: { USD: 1, NGN: 1600 } },
  });
  assert.equal(result.conversions.price.from, 'USD');
  assert.equal(result.conversions.price.to, 'NGN');
  assert.equal(result.conversions.price.rate, 1600);
  assert.equal(result.conversions.price.amount, 12800 * 1600);
  assert.equal(result.conversions.price.applied, true);
  assert.equal(result.conversions.price.text, 'NGN 20,480,000.00');
});

test('normalizeVehicle：缺汇率时保留原价并 warning', () => {
  const result = normalizeVehicle(fixture('us-toyota'), { targetCurrency: 'EUR' });
  assert.equal(result.conversions.price, null);
  assert.ok(result.warnings.some((w) => w.code === 'missing_exchange_rate'));
  assert.equal(result.vehicle.price.currency, 'USD');
});

test('normalizeVehicle：targetCurrency 与原币种相同不换算', () => {
  const result = normalizeVehicle(fixture('us-toyota'), { targetCurrency: 'USD' });
  assert.equal(result.conversions.price.applied, false);
  assert.equal(result.conversions.price.rate, 1);
});

test('normalizeVehicle：里程 km <-> mi 换算', () => {
  const result = normalizeVehicle(fixture('us-toyota'), { targetMileageUnit: 'mi' });
  assert.equal(result.conversions.mileage.from, 'km');
  assert.equal(result.conversions.mileage.to, 'mi');
  assert.equal(result.conversions.mileage.value, Math.round(71440 / KM_PER_MILE));
  assert.equal(result.conversions.mileage.applied, true);
});

test('normalizeVehicle：结果字段顺序与形状稳定', () => {
  const first = normalizeVehicle(fixture('us-toyota'));
  const second = normalizeVehicle(fixture('us-toyota'));
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first), ['ok', 'vehicle', 'conversions', 'warnings', 'missing']);
  assert.deepEqual(Object.keys(first.vehicle), [
    'brand', 'model', 'trim', 'year', 'title', 'price', 'mileage',
    'transmission', 'fuelType', 'bodyType', 'drivetrain', 'color', 'condition', 'vin',
  ]);
});

test('normalizeVehicle：vehicle 包装 + 扁平字段覆盖', () => {
  const result = normalizeVehicle({
    vehicle: { brand: 'Toyota', model: 'Corolla', year: 2020 },
    year: 2021,
    price: 10000,
  });
  assert.equal(result.vehicle.year, 2021);
  assert.equal(result.vehicle.brand, 'Toyota');
  assert.equal(result.vehicle.price.currency, 'USD');
  assert.ok(result.warnings.some((w) => w.code === 'currency_assumed'));
});

test('normalizeParams：拆分车辆字段与换算选项', () => {
  const options = normalizeParams({
    brand: 'Toyota',
    targetCurrency: 'NGN',
    targetMileageUnit: 'mi',
    exchangeRates: { base: 'USD', rates: { USD: 1, NGN: 1600 } },
  });
  assert.equal(options.vehicle.brand, 'Toyota');
  assert.equal(options.targetCurrency, 'NGN');
  assert.equal(options.targetMileageUnit, 'mi');
  assert.equal(options.exchangeRates.base, 'USD');
});

test('parseYear 的边界值', () => {
  assert.equal(parseYear(MIN_YEAR), MIN_YEAR);
  assert.equal(parseYear(MAX_YEAR), MAX_YEAR);
});
