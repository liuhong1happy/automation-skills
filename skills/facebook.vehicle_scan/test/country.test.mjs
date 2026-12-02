import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectCity,
  detectCurrency,
  detectLanguage,
  detectLocationLoose,
  detectPhoneCountry,
  detectVietnameseScript,
  inferCountry,
  matchesCountryFilters,
  maskVehicleOriginMentions,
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

/* ------------------------------------------------------------------ */
/* 真实资料回归：Owerri/Imo State + 尼日利亚本地手机号                  */
/* https://www.facebook.com/profile.php?id=61591867590919               */
/* ------------------------------------------------------------------ */

test('inferCountry: Owerri / Imo State resolves to NG via profile_location', () => {
  // 整个真实资料：姓名 + 城市 + tel: 电话（城市 0.9 最高，source=profile_location）。
  const profile = inferCountry({
    nameText: 'Chinedu Okafor',
    bioText: 'Lives in Owerri, Imo State',
    phoneText: '08138312278',
  });
  assert.equal(profile.countryCode, 'NG');
  assert.equal(profile.city, 'Owerri');
  assert.equal(profile.countrySource, 'profile_location');
  assert.ok(profile.countryConfidence >= 0.6);

  for (const bioText of ['Owerri', 'Lives in Owerri', 'Owerri, Imo State', 'Imo State Nigeria']) {
    const result = inferCountry({ bioText });
    assert.equal(result.countryCode, 'NG', bioText);
    assert.equal(result.countryName, 'Nigeria', bioText);
    assert.equal(result.region, 'West Africa', bioText);
    assert.equal(result.countrySource, 'profile_location', bioText);
    assert.ok(result.countryConfidence >= 0.6, bioText);
  }
  assert.equal(detectCity('Owerri, Imo State').city, 'Owerri');
  assert.equal(detectCity('Orlu, Imo State').countryCode, 'NG');
  assert.equal(detectCity('Okigwe').countryCode, 'NG');
});

test('inferCountry: unlabeled Nigerian local phone in profile bio gives phone_prefix NG', () => {
  for (const phone of ['08138312278', '08038312278', '07038312278', '09038312278', '09138312278', '+234 813 831 2278', '+2348138312278']) {
    const result = inferCountry({ bioText: phone });
    assert.equal(result.countryCode, 'NG', phone);
    assert.equal(result.countrySource, 'phone_prefix', phone);
    assert.ok(result.countryConfidence >= 0.6, phone);
  }

  // detectPhoneCountry 单独调用：简介上下文允许无标签，帖子/任意外呼默认仍要标签。
  const bio = detectPhoneCountry('08138312278', { allowUnlabeledLocal: true });
  assert.equal(bio.countryCode, 'NG');
  assert.equal(bio.confidence, 0.72);
  assert.equal(detectPhoneCountry('08138312278'), null);
  assert.equal(detectPhoneCountry('WhatsApp 08138312278').countryCode, 'NG');

  // 结构化电话字段（主页 tel: 链接抽出的号码）同样无需电话标签。
  const structured = inferCountry({ phoneText: '08138312278' });
  assert.equal(structured.countryCode, 'NG');
  assert.equal(structured.countrySource, 'phone_prefix');
  assert.ok(structured.countryConfidence >= 0.6);
  assert.equal(inferCountry({ phoneText: 'toyota camry 0813' }).countryCode, null);
});

test('inferCountry: arbitrary numbers never become Nigeria', () => {
  const cases = [
    { bioText: '0813831227' }, // 10 位，长度不足
    { bioText: '081383122789' }, // 12 位
    { bioText: '12345678901' },
    { bioText: '08138312278X' },
    { bioText: 'ID08138312278' },
    { postsText: ['stock 08138312278'] }, // 帖子无电话标签，不猜
    { postsText: ['order 08138312278 units'] },
  ];
  for (const input of cases) {
    const result = inferCountry(input);
    assert.equal(result.countryCode, null, JSON.stringify(input));
    assert.equal(result.countrySource, 'unknown', JSON.stringify(input));
  }
});

/* ------------------------------------------------------------------ */
/* 真实资料回归：越南语姓名（无城市/电话）                              */
/* https://www.facebook.com/profile.php?id=61583016261809               */
/* ------------------------------------------------------------------ */

test('inferCountry: Vietnamese name yields VN from script with enough confidence', () => {
  const result = inferCountry({ nameText: 'Nguyễn Thị Hồng' });
  assert.equal(result.countryCode, 'VN');
  assert.equal(result.countryName, 'Vietnam');
  assert.equal(result.region, 'Southeast Asia');
  assert.equal(result.countrySource, 'language');
  assert.ok(result.countryConfidence >= 0.6);

  // 同一文字出现在简介/帖子也成立（姓名缺失时仍能定国家）。
  const bio = inferCountry({ bioText: 'Nguyễn Thị Hồng' });
  assert.equal(bio.countryCode, 'VN');
  assert.equal(bio.countrySource, 'language');
  assert.ok(bio.countryConfidence >= 0.6);

  const post = inferCountry({ postsText: ['Xe Toyota Camry đang bán, giá tốt'] });
  assert.equal(post.countryCode, 'VN');
  assert.equal(post.countrySource, 'language');
  assert.ok(post.countryConfidence >= 0.6);

  assert.equal(inferCountry({ nameText: 'Đặng Thùy Linh' }).countryCode, 'VN');
  assert.equal(inferCountry({ nameText: 'Trần Văn An' }).countryCode, 'VN');
  assert.equal(detectVietnameseScript('Nguyễn Thị Hồng').strength, 2);
});

test('inferCountry: generic Latin names are not misclassified as Vietnamese', () => {
  const names = [
    'José García',
    'François Müller',
    'João Silva',
    'Nuñez Pérez',
    'Søren Kjær',
    'İsmail Yılmaz',
    'Grzegorz Brzęczyszczykiewicz',
    'Patrick Okafor',
    'Adebayo Ogunlesi',
  ];
  for (const nameText of names) {
    const result = inferCountry({ nameText });
    assert.equal(result.countryCode, null, nameText);
    assert.equal(result.countrySource, 'unknown', nameText);
    assert.equal(detectVietnameseScript(nameText), null, nameText);
  }
});

/* ------------------------------------------------------------------ */
/* 真实资料回归：中文界面的越南资料（Bộ sưu tập → Bo/SL 假阳性）        */
/* https://www.facebook.com/profile.php?id=61583016261809               */
/* ------------------------------------------------------------------ */

const HUONG_BIO_LINES = '商务 · 河内市 · 住在河内市 · 来自興安省 · Bộ sưu tập · Ảnh · Bạn bè · Xem tất cả · Thêm · Chỉnh sửa';

test('detectCity: Facebook UI labels never become cities', () => {
  for (const label of ['Bộ sưu tập', 'Ảnh', 'Bạn bè', 'Xem tất cả', 'Thêm', 'Chỉnh sửa', 'Collections', 'Photos', 'Friends', 'See all', 'Edit', '简介', '照片', '朋友']) {
    assert.equal(detectCity(label), null, label);
  }
  // 关键回归：Bộ sưu tập 归一化后的 "bo" 曾经命中塞拉利昂城市 Bo。
  const noise = inferCountry({ bioText: 'Bộ sưu tập · Ảnh · Bạn bè' });
  assert.equal(noise.countryCode, null);
  assert.notEqual(noise.countryCode, 'SL');
  assert.notEqual(noise.countrySource, 'profile_location');

  // 有地点线索时，短城市名（Aba）仍然可以识别。
  assert.equal(inferCountry({ bioText: 'Car dealer in Aba' }).countryCode, 'NG');
});

test('inferCountry: Hương Trần profile — name wins as VN/language, no SL', () => {
  const result = inferCountry({
    nameText: 'Hương Trần',
    bioText: HUONG_BIO_LINES,
    phoneText: '0945.392468',
  });
  assert.equal(result.countryCode, 'VN');
  assert.equal(result.countryName, 'Vietnam');
  assert.equal(result.region, 'Southeast Asia');
  assert.equal(result.countrySource, 'language');
  assert.ok(result.countryConfidence >= 0.85);
  assert.notEqual(result.countryCode, 'SL');
  // 同国的城市候选被合并进结果。
  assert.equal(result.city, 'Hanoi');
});

test('inferCountry: Vietnamese location lines and 09 local phone resolve to VN', () => {
  // 只有简介（没有姓名）时，城市线索本身也要能定 VN。
  const location = inferCountry({ bioText: HUONG_BIO_LINES });
  assert.equal(location.countryCode, 'VN');
  assert.equal(location.countrySource, 'profile_location');
  assert.equal(location.city, 'Hanoi');
  assert.ok(location.countryConfidence >= 0.6);

  assert.equal(detectCity('住在河内市').city, 'Hanoi');
  assert.equal(detectCity('来自興安省').countryCode, 'VN');
  assert.equal(detectCity('来自興安省').city, 'Hưng Yên');
  assert.equal(detectCity('Hanoi').countryCode, 'VN');
  assert.equal(detectCity('Hưng Yên').countryCode, 'VN');

  const local = inferCountry({ phoneText: '0945.392468' });
  assert.equal(local.countryCode, 'VN');
  assert.equal(local.countrySource, 'phone_prefix');
  assert.ok(local.countryConfidence >= 0.6);

  assert.equal(detectPhoneCountry('+84 945 392 468').countryCode, 'VN');
  assert.equal(detectPhoneCountry('0945.392468', { allowUnlabeledLocal: true }).countryCode, 'VN');

  // 03/07/08 号段只认带电话标签的写法；05x 与加纳重叠，无标签不收。
  assert.equal(detectPhoneCountry('0812345678', { allowUnlabeledLocal: true }), null);
  assert.equal(detectPhoneCountry('Call 0812345678').countryCode, 'VN');

  // 任意数字不猜。
  assert.equal(detectPhoneCountry('094539246', { allowUnlabeledLocal: true }), null);
  assert.equal(detectPhoneCountry('09453924689', { allowUnlabeledLocal: true }), null);
  assert.equal(detectPhoneCountry('0945392468X', { allowUnlabeledLocal: true }), null);
});

test('inferCountry: unavailable profile degrades to no country without inventing one', () => {
  const unavailable = inferCountry({ bioText: '内容暂时无法显示' });
  assert.equal(unavailable.countryCode, null);
  assert.equal(unavailable.countryName, null);
  assert.equal(inferCountry().countryCode, null);
  assert.equal(inferCountry().countrySource, 'unknown');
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

test('vehicle location: origin/spec mentions and seller phone do not decide the car country', () => {
  // "Belgium standard" 是尼日利亚市场的欧规二手车说法，车在 Port Harcourt。
  const belgiumStandard = 'NEW ARRIVAL Highest Grade 2008 Toyota Camry, Belgium standard. '
    + 'Location: port Harcourt. Price ₦5,700,000';
  assert.equal(maskVehicleOriginMentions(belgiumStandard).includes('belgium'), false);
  const be = inferCountry({
    postsText: [maskVehicleOriginMentions(belgiumStandard)],
    ignorePhone: true,
  });
  assert.equal(be.countryCode, 'NG');
  assert.equal(be.city, 'Port Harcourt');

  // "Direct Belgium" 也只在说进口来源；群名 Enugu + 奈拉 指尼日利亚。
  const directBelgium = 'New arrival Super grade direct Belgium Toyota Hummer 2 bus 25.5 million naira only';
  const direct = inferCountry({
    postsText: [maskVehicleOriginMentions(directBelgium)],
    groupText: "Car's for sale in Enugu state",
    ignorePhone: true,
  });
  assert.equal(direct.countryCode, 'NG');

  // 真正写“location Belgium”仍判 BE。
  const located = inferCountry({
    postsText: [maskVehicleOriginMentions('Toyota RAV4, location Belgium, €12,000')],
    ignorePhone: true,
  });
  assert.equal(located.countryCode, 'BE');

  // 卖家 +971 WhatsApp 号不能把奈拉报价、Port Harcourt 群里的车判成阿联酋。
  const uaePhone = '2015model G63 amg full loaded gcc spec 68 million naria to doorstep '
    + 'Call or whatsup +971503769562';
  const uae = inferCountry({
    postsText: [maskVehicleOriginMentions(uaePhone)],
    groupText: 'Car Dealers Arena Port Harcourt 🇳🇬',
    ignorePhone: true,
  });
  assert.equal(uae.countryCode, 'NG');
});

test('vehicle location: "Nigeria used" is local usage, not an origin spec', () => {
  const text = 'Nigeria used Toyota Camry, first body, location Lagos';
  assert.equal(maskVehicleOriginMentions(text).includes('nigeria'), true);
  const country = inferCountry({
    postsText: [maskVehicleOriginMentions(text)],
    ignorePhone: true,
  });
  assert.equal(country.countryCode, 'NG');
});

test('vehicle location: Belgium as a grade word and "Mad" as a word', () => {
  for (const text of [
    'Extremely clean Peugeot 206 with Belgium Engine and Gear, location Maraba',
    'Bring your Belgium and compare it with the clean Rx 300, 4.6 million',
    '2013 Honda CRV just like Belgium available @ 10.5 million',
  ]) {
    const country = inferCountry({ postsText: [maskVehicleOriginMentions(text)], ignorePhone: true });
    assert.notEqual(country.countryCode, 'BE', text);
  }
  const mad = inferCountry({
    postsText: [maskVehicleOriginMentions('Mad distress Foreign used Toyota corolla 2015 Price 8m Location nyanya')],
    ignorePhone: true,
  });
  assert.notEqual(mad.countryCode, 'MA');
});

test('vehicle location: "UK baby" is a provenance phrase, location Benin wins', () => {
  const text = 'Cheap Honda Accord UK baby Engine untempered Location Benin Call 0704';
  const country = inferCountry({ postsText: [maskVehicleOriginMentions(text)], ignorePhone: true });
  assert.equal(country.countryCode, 'BJ');
});
