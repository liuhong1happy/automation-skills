import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildTermSets,
  extractCondition,
  extractMileageKm,
  extractPriceText,
  extractVehiclesFromText,
  parsePriceNumber,
} from '../src/params.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(HERE, '..', 'data');

async function loadTerms() {
  const [vehicle, buyer] = await Promise.all([
    readFile(path.join(DATA, 'vehicle_terms.json'), 'utf8').then(JSON.parse),
    readFile(path.join(DATA, 'buyer_terms.json'), 'utf8').then(JSON.parse),
  ]);
  return buildTermSets(vehicle, buyer);
}

test('extractVehiclesFromText: one post with multiple cars is split into multiple vehicles', async () => {
  const terms = await loadTerms();
  const text = [
    '1. Toyota Camry 2016 for sale, price N8,500,000, Lagos',
    '2. Honda Accord 2018, N6.2m, Abuja',
    'BYD Song Plus 2022 brand new, $18,500, 30,000km',
  ].join('\n');
  const vehicles = extractVehiclesFromText(text, { terms });
  assert.equal(vehicles.length, 3);
  assert.deepEqual(vehicles.map((vehicle) => [vehicle.brand, vehicle.model, vehicle.year]), [
    ['Toyota', 'Camry', 2016],
    ['Honda', 'Accord', 2018],
    ['BYD', 'Song Plus', 2022],
  ]);
  assert.equal(vehicles[0].price, 8500000);
  assert.equal(vehicles[0].currency, 'NGN');
  assert.equal(vehicles[1].price, 6200000);
  assert.equal(vehicles[2].price, 18500);
  assert.equal(vehicles[2].currency, 'USD');
  assert.equal(vehicles[2].mileageKm, 30000);
  assert.equal(vehicles[2].condition, 'new');
});

test('extractVehiclesFromText: two brands on one line are split', async () => {
  const terms = await loadTerms();
  const vehicles = extractVehiclesFromText(
    'Toyota Camry 2016 going for N8.5m; Honda CR-V 2019 ₦9.5m',
    { terms },
  );
  assert.deepEqual(vehicles.map((vehicle) => [vehicle.brand, vehicle.model, vehicle.year]), [
    ['Toyota', 'Camry', 2016],
    ['Honda', 'CR-V', 2019],
  ]);
});

test('extractVehiclesFromText: required Chinese brands and models are recognized', async () => {
  const terms = await loadTerms();
  const cases = [
    ['BYD Song Plus 2022, $18,500', 'BYD', 'Song Plus'],
    ['Chery Tiggo 8 2021, 12万', 'Chery', 'Tiggo 8'],
    ['Geely Coolray 2020, N9m', 'Geely', 'Coolray'],
    ['Haval H6 2021, N12m', 'Haval', 'H6'],
    ['GWM Poer 2020 for sale', 'GWM', 'Poer'],
    ['Changan CS75 2019, ₦9m', 'Changan', 'CS75'],
    ['DFSK Glory 580 2020, N7m', 'DFSK', 'Glory 580'],
    ['JAC T8 2021, N10m', 'JAC', 'T8'],
    ['Jetour X70 2020, N11m', 'Jetour', 'X70'],
    ['Omoda 5 2023, $15,000', 'Omoda', '5'],
    ['Jaecoo J7 2023, $16,000', 'Jaecoo', 'J7'],
    ['Wuling Hongguang 2019, 3.5万', 'Wuling', 'Hongguang'],
    ['GAC GS8 2020, N14m', 'GAC', 'GS8'],
    ['Hongqi HS5 2021, $20,000', 'Hongqi', 'HS5'],
    ['Exeed TXL 2020, $14,000', 'Exeed', 'TXL'],
    ['Tank 300 2022, $25,000', 'Tank', 'Tank 300'],
    ['MG ZS 2021, N8m', 'MG', 'ZS'],
    ['Zeekr 001 2023, $30,000', 'Zeekr', '001'],
    ['Li Auto L7 2023, $35,000', 'Li Auto', 'L7'],
    ['NIO ES6 2022, $32,000', 'NIO', 'ES6'],
    ['XPeng G6 2023, $28,000', 'XPeng', 'G6'],
  ];
  for (const [text, brand, model] of cases) {
    const [vehicle] = extractVehiclesFromText(text, { terms });
    assert.ok(vehicle, `${text} produced no vehicle`);
    assert.equal(vehicle.brand, brand, text);
    assert.equal(vehicle.model, model, text);
  }
});

test('extractVehiclesFromText: price/currency/mileage/condition/status/quantity', async () => {
  const terms = await loadTerms();
  const [vehicle] = extractVehiclesFromText(
    'Toyota Hilux 2018 tokunbo, 45,000km, ₦12.5m, sold',
    { terms, sourcePostUrl: 'https://www.facebook.com/dealer/posts/1' },
  );
  assert.equal(vehicle.year, 2018);
  assert.equal(vehicle.price, 12500000);
  assert.equal(vehicle.currency, 'NGN');
  assert.equal(vehicle.mileageKm, 45000);
  assert.equal(vehicle.condition, 'tokunbo');
  assert.equal(vehicle.vehicleStatus, 'sold');
  assert.equal(vehicle.sourcePostUrl, 'https://www.facebook.com/dealer/posts/1');

  const [multi] = extractVehiclesFromText('Toyota Hilux x2 for sale, N20m', { terms });
  assert.equal(multi.quantity, 2);
});

test('extractVehiclesFromText: never invents brands/models or vehicles', async () => {
  const terms = await loadTerms();
  assert.deepEqual(extractVehiclesFromText('Toyota is my favourite brand', { terms }), []);
  assert.deepEqual(extractVehiclesFromText('Cars for sale, call me', { terms }), []);
  assert.deepEqual(extractVehiclesFromText('Beautiful weather today', { terms }), []);
  assert.deepEqual(extractVehiclesFromText('', { terms }), []);
  assert.deepEqual(extractVehiclesFromText('Toyota Camry 2016', { terms: null }), []);
});

test('extractVehiclesFromText: evidence records matched terms and stays within 500 chars', async () => {
  const terms = await loadTerms();
  const [vehicle] = extractVehiclesFromText(
    'TOYOTA CAMRY 2016 FOR SALE, PRICE N8,500,000',
    { terms, postedAt: '2026-11-20T10:00:00.000Z' },
  );
  assert.match(vehicle.evidence, /^\[hit: /);
  assert.match(vehicle.evidence, /for sale/);
  assert.ok(vehicle.evidence.length <= 500);
  assert.equal(vehicle.postedAt, '2026-11-20T10:00:00.000Z');
});

test('price helpers: parse naira millions, 万, USD and mileage', () => {
  assert.equal(parsePriceNumber('N8,500,000'), 8500000);
  assert.equal(parsePriceNumber('₦9.5m'), 9500000);
  assert.equal(parsePriceNumber('6.5m naira'), 6500000);
  assert.equal(parsePriceNumber('18万'), 180000);
  assert.equal(parsePriceNumber('$18,500'), 18500);
  assert.equal(parsePriceNumber('no price'), null);

  assert.equal(extractPriceText('2019 Toyota Camry, 45,000km'), null);
  assert.equal(extractMileageKm('45,000 km'), 45000);
  assert.equal(extractMileageKm('30,000 miles'), 48280);
  assert.equal(extractCondition('Clean foreign used Lexus'), 'foreign_used');
  assert.equal(extractCondition('Brand new Toyota'), 'new');
});
