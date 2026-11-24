import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectCity,
  detectCurrency,
  detectLanguage,
  detectLocationLoose,
  detectPhoneCountry,
  inferCountry,
  matchesCountryFilters,
} from '../src/params.mjs';

const REQUIRED_CITY_CASES = [
  ['NG', 'Lagos'], ['NG', 'Abuja'], ['NG', 'Port Harcourt'],
  ['GH', 'Accra'], ['GH', 'Kumasi'],
  ['KE', 'Nairobi'], ['KE', 'Mombasa'],
  ['TZ', 'Dar es Salaam'], ['TZ', 'Arusha'],
  ['UG', 'Kampala'], ['UG', 'Gulu'],
  ['ZA', 'Johannesburg'], ['ZA', 'Cape Town'],
  ['EG', 'Cairo'], ['EG', 'Alexandria'],
  ['MA', 'Casablanca'], ['MA', 'Marrakech'],
  ['CI', 'Abidjan'], ['CI', 'Bouake'],
  ['SN', 'Dakar'], ['SN', 'Thies'],
  ['CM', 'Douala'], ['CM', 'Yaounde'],
  ['ET', 'Addis Ababa'], ['ET', 'Hawassa'],
  ['VN', 'Hanoi'], ['VN', 'Ho Chi Minh City'],
  ['ID', 'Jakarta'], ['ID', 'Surabaya'],
  ['TH', 'Bangkok'], ['TH', 'Chiang Mai'],
  ['MY', 'Kuala Lumpur'], ['MY', 'Penang'],
  ['PH', 'Manila'], ['PH', 'Cebu'],
  ['KZ', 'Almaty'], ['KZ', 'Astana'],
  ['UZ', 'Tashkent'], ['UZ', 'Samarkand'],
  ['KG', 'Bishkek'], ['KG', 'Osh'],
  ['TJ', 'Dushanbe'], ['TJ', 'Khujand'],
];

const EXPANDED_CITY_CASES = [
  ['DZ', 'Algiers'], ['DZ', 'Oran'], ['TN', 'Sfax'], ['LY', 'Benghazi'],
  ['SD', 'Khartoum'], ['BW', 'Gaborone'], ['NA', 'Windhoek'],
  ['GN', 'Conakry'], ['SL', 'Freetown'], ['LR', 'Monrovia'], ['GM', 'Banjul'],
  ['MW', 'Lilongwe'], ['MG', 'Antananarivo'], ['MU', 'Port Louis'],
  ['DJ', 'Djibouti'], ['SO', 'Mogadishu'], ['ER', 'Asmara'], ['SS', 'Juba'],
  ['MR', 'Nouakchott'], ['TD', "N'Djamena"], ['CF', 'Bangui'], ['GQ', 'Malabo'],
  ['CD', 'Kinshasa'], ['AO', 'Luanda'], ['MZ', 'Maputo'], ['ZM', 'Lusaka'],
  ['ZW', 'Harare'], ['RW', 'Kigali'], ['BI', 'Bujumbura'], ['ML', 'Bamako'],
  ['BF', 'Ouagadougou'], ['NE', 'Niamey'], ['TG', 'Lome'], ['BJ', 'Cotonou'],
  ['CG', 'Brazzaville'], ['GA', 'Libreville'],
  ['MM', 'Yangon'], ['KH', 'Phnom Penh'], ['LA', 'Vientiane'],
  ['BN', 'Bandar Seri Begawan'], ['TL', 'Dili'],
  ['TM', 'Ashgabat'], ['AZ', 'Baku'], ['GE', 'Tbilisi'], ['AM', 'Yerevan'], ['MN', 'Ulaanbaatar'],
  ['CL', 'Santiago'], ['CO', 'Medellin'], ['PE', 'Arequipa'], ['EC', 'Guayaquil'],
  ['DO', 'Santo Domingo'], ['GT', 'Quetzaltenango'], ['PA', 'Colon'],
  ['PY', 'Asuncion'], ['UY', 'Montevideo'], ['BO', 'Cochabamba'], ['VE', 'Maracaibo'],
  ['CR', 'Alajuela'], ['MX', 'Monterrey'], ['BR', 'Curitiba'],
];

test('detectCity: expanded country/city dictionary resolves text to the right country', () => {
  for (const [countryCode, city] of EXPANDED_CITY_CASES) {
    const detected = detectCity(`Toyota Hilux for sale in ${city}`);
    assert.ok(detected, `missing city ${city}`);
    assert.equal(detected.countryCode, countryCode, `${city} should map to ${countryCode}`);
    assert.equal(detected.city, city, city);
  }
});

test('inferCountry: expanded countries carry region plus city and keep unknown when no signal', () => {
  const cases = [
    ['Car dealer in Algiers, Algeria', 'DZ', 'North Africa'],
    ['Car dealer in Gaborone, Botswana', 'BW', 'Southern Africa'],
    ['Car dealer in Dili, Timor-Leste', 'TL', 'Southeast Asia'],
    ['Car dealer in Baku, Azerbaijan', 'AZ', 'Central Asia'],
    ['Car dealer in Medellin, Colombia', 'CO', 'South America'],
    ['Car dealer in Santo Domingo, Dominican Republic', 'DO', 'North America'],
  ];
  for (const [bioText, countryCode, region] of cases) {
    const result = inferCountry({ bioText });
    assert.equal(result.countryCode, countryCode, bioText);
    assert.equal(result.region, region, bioText);
    assert.ok(result.city, bioText);
  }
  assert.equal(inferCountry({ bioText: 'Just a car enthusiast' }).countryCode, null);
});

test('detectCity: covers every required country with major cities', () => {
  for (const [countryCode, city] of REQUIRED_CITY_CASES) {
    const detected = detectCity(`Cars available in ${city}`);
    assert.ok(detected, `missing city ${city}`);
    assert.equal(detected.countryCode, countryCode, city);
    assert.equal(detected.city, city, city);
  }
});

test('inferCountry: bio location gives country/region/city with profile_location source', () => {
  const result = inferCountry({ bioText: 'Car dealer in Lagos, Nigeria | Tokunbo cars' });
  assert.deepEqual(result, {
    countryCode: 'NG',
    countryName: 'Nigeria',
    region: 'West Africa',
    city: 'Lagos',
    countrySource: 'profile_location',
    countryConfidence: 0.9,
  });
});

test('inferCountry: page address beats post/currency signals', () => {
  const result = inferCountry({
    profileUrl: 'https://www.facebook.com/lagos-autos',
    bioText: 'Vehicle importer',
    postsText: ['Container arriving from Ghana, prices in cedis'],
  });
  assert.equal(result.countryCode, 'NG');
  assert.equal(result.city, 'Lagos');
  assert.equal(result.countrySource, 'page_address');
  assert.ok(result.countryConfidence >= 0.8);
});

test('detectLocationLoose: vanity slugs match whole words only, never bare substrings', () => {
  assert.equal(detectLocationLoose('lagos autos').countryCode, 'NG');
  assert.equal(detectLocationLoose('lagosautos'), null);
  assert.equal(detectLocationLoose('accramotors'), null);
  assert.equal(detectLocationLoose('accra motors').countryCode, 'GH');
  // 裸子串不再臆造国家。
  assert.equal(inferCountry({ profileUrl: 'https://www.facebook.com/lagosautos' }).countryCode, null);
});

test('inferCountry: post city/currency used only when no stronger signal', () => {
  const city = inferCountry({ postsText: ['Toyota Camry for sale in Accra'] });
  assert.equal(city.countryCode, 'GH');
  assert.equal(city.countrySource, 'city_mention');

  const currency = inferCountry({ postsText: ['Toyota Camry, price 9.5m naira'] });
  assert.equal(currency.countryCode, 'NG');
  assert.equal(currency.countrySource, 'currency');
  assert.ok(currency.countryConfidence <= 0.55);
});

test('inferCountry: phone prefix and conflict resolution by highest confidence', () => {
  const phone = inferCountry({ bioText: 'Call or WhatsApp +234 803 123 4567' });
  assert.equal(phone.countryCode, 'NG');
  assert.equal(phone.countrySource, 'phone_prefix');
  assert.ok(phone.countryConfidence >= 0.85);

  // bio says Ghana (0.88) but international phone +234 (0.9) wins by confidence.
  // bio 城市 Ghana 与 +234 电话同为 0.9，同分按 source 优先级取 profile_location。
  const conflict = inferCountry({ bioText: 'Dealer in Accra, Ghana. Call +234 803 123 4567' });
  assert.equal(conflict.countryCode, 'GH');
  assert.equal(conflict.countrySource, 'profile_location');
});

test('inferCountry: XOF only identifies the region, never a country', () => {
  const result = inferCountry({ postsText: ['Toyota Camry, prix 8 500 000 FCFA'] });
  assert.equal(result.countryCode, null);
  assert.equal(result.countryName, null);
  assert.equal(result.region, 'West Africa');
  assert.equal(result.countrySource, 'currency');
});

test('inferCountry: no signal stays unknown and never guesses', () => {
  assert.deepEqual(inferCountry({ bioText: 'Beautiful sunsets and good food' }), {
    countryCode: null,
    countryName: null,
    region: null,
    city: null,
    countrySource: 'unknown',
    countryConfidence: 0,
  });
  assert.deepEqual(inferCountry(), {
    countryCode: null,
    countryName: null,
    region: null,
    city: null,
    countrySource: 'unknown',
    countryConfidence: 0,
  });
});

test('detectCurrency / detectPhoneCountry: required currencies and codes', () => {
  assert.equal(detectCurrency('₦9.5m').currency, 'NGN');
  assert.equal(detectCurrency('GH₵ 120,000').currency, 'GHS');
  assert.equal(detectCurrency('KSh 2,500,000').currency, 'KES');
  assert.equal(detectCurrency('1.2 tỷ VND').currency, 'VND');
  assert.equal(detectCurrency('₸ 12,000,000').currency, 'KZT');
  assert.equal(detectCurrency('RM 95,000').currency, 'MYR');
  assert.equal(detectCurrency('CHF 80,000'), null);

  assert.equal(detectPhoneCountry('+254 712 345 678').countryCode, 'KE');
  assert.equal(detectPhoneCountry('+84 912 345 678').countryCode, 'VN');
  assert.equal(detectPhoneCountry('+998 90 123 45 67').countryCode, 'UZ');
  assert.equal(detectPhoneCountry('WhatsApp 0803 123 4567').countryCode, 'NG');
  assert.equal(detectPhoneCountry('WhatsApp 024 123 4567').countryCode, 'GH');
  assert.equal(detectPhoneCountry('price N8,500,000'), null);
});

test('detectLanguage: script/language weak signals', () => {
  assert.equal(detectLanguage('Xe Toyota Camry đang bán, giá tốt').language, 'vi');
  assert.equal(detectLanguage('سيارة تويوتا للبيع').language, 'ar');
  assert.equal(detectLanguage('Toyota Camry ขายแล้ว').language, 'th');
  assert.equal(detectLanguage('Продается Toyota Camry').language, 'ru');
  assert.equal(detectLanguage('Mobil Toyota Camry dijual').language, 'id');
  assert.equal(detectLanguage('Kereta Toyota Camry untuk dijual').language, 'ms');
  assert.equal(detectLanguage('Toyota Camry for sale, price 9m').language, 'en');
});

test('detectLanguage: language/script yields only a region, never a country', () => {
  const cases = [
    ['Toyota Camry ขายแล้ว', 'th', 'Southeast Asia'],
    ['出售 丰田凯美瑞', 'zh', 'East Asia'],
    ['Xe Toyota Camry đang bán', 'vi', 'Southeast Asia'],
    ['ተጎዳኝ መኪና', 'am', 'East Africa'],
    ['Mobil Toyota Camry dijual', 'id', 'Southeast Asia'],
    ['Kereta Toyota Camry untuk dijual', 'ms', 'Southeast Asia'],
    ['Toyota Camry for sale, price 9m', 'en', null],
  ];
  for (const [text, language, region] of cases) {
    const detected = detectLanguage(text);
    assert.equal(detected.language, language, text);
    assert.equal(detected.countryCode, null, text);
    assert.equal(detected.region, region, text);
  }

  // 泰文/中文/越南文/阿姆哈拉文单独出现时，inferCountry 只给区域。
  const thai = inferCountry({ bioText: 'Toyota Camry ขายแล้ว' });
  assert.equal(thai.countryCode, null);
  assert.equal(thai.region, 'Southeast Asia');
  const zh = inferCountry({ bioText: '丰田凯美瑞，车况很好' });
  assert.equal(zh.countryCode, null);
  assert.equal(zh.region, 'East Asia');
});

test('matchesCountryFilters: country/region filters, unknown does not match', () => {
  const ng = { countryCode: 'NG', region: 'West Africa' };
  assert.equal(matchesCountryFilters(ng, {}), true);
  assert.equal(matchesCountryFilters(ng, { countries: ['NG'] }), true);
  assert.equal(matchesCountryFilters(ng, { countries: ['GH'] }), false);
  assert.equal(matchesCountryFilters(ng, { regions: ['west africa'] }), true);
  assert.equal(matchesCountryFilters(ng, { regions: ['East Africa'] }), false);
  assert.equal(matchesCountryFilters(ng, { countries: ['NG'], regions: ['West Africa'] }), true);
  assert.equal(matchesCountryFilters({ countryCode: null, region: null }, { countries: ['NG'] }), false);
});
