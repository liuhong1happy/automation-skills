// 纯函数：国家 / 区域 / 城市判定。
//
// 设计原则：
//   - 只根据明确信号判定（主页地址、个人简介、电话区号、城市地名词典、币种、语言/群组）；
//   - 冲突时取置信度最高者，同分按 source 优先级；
//   - 没有任何信号时 countryCode=null、countrySource=unknown，绝不猜测。
//
// 本文件不 import 浏览器、网络或 sidecar 模块；`node --test` 直接覆盖。
// 该文件在 facebook.market_scan 与 facebook.audience_analyze 两个 skill 目录内
// 各保存一份（skill 必须自包含，禁止跨 skill import）。

/* ------------------------------------------------------------------ */
/* 国家与区域目录                                                       */
/* ------------------------------------------------------------------ */

export const COUNTRY_TABLE = Object.freeze({
  NG: { name: 'Nigeria', region: 'West Africa' },
  GH: { name: 'Ghana', region: 'West Africa' },
  CI: { name: "Côte d'Ivoire", region: 'West Africa' },
  SN: { name: 'Senegal', region: 'West Africa' },
  BJ: { name: 'Benin', region: 'West Africa' },
  TG: { name: 'Togo', region: 'West Africa' },
  BF: { name: 'Burkina Faso', region: 'West Africa' },
  ML: { name: 'Mali', region: 'West Africa' },
  NE: { name: 'Niger', region: 'West Africa' },
  CM: { name: 'Cameroon', region: 'Central Africa' },
  CD: { name: 'DR Congo', region: 'Central Africa' },
  CG: { name: 'Congo', region: 'Central Africa' },
  GA: { name: 'Gabon', region: 'Central Africa' },
  KE: { name: 'Kenya', region: 'East Africa' },
  TZ: { name: 'Tanzania', region: 'East Africa' },
  UG: { name: 'Uganda', region: 'East Africa' },
  ET: { name: 'Ethiopia', region: 'East Africa' },
  RW: { name: 'Rwanda', region: 'East Africa' },
  BI: { name: 'Burundi', region: 'East Africa' },
  ZA: { name: 'South Africa', region: 'Southern Africa' },
  MZ: { name: 'Mozambique', region: 'Southern Africa' },
  ZM: { name: 'Zambia', region: 'Southern Africa' },
  ZW: { name: 'Zimbabwe', region: 'Southern Africa' },
  AO: { name: 'Angola', region: 'Southern Africa' },
  EG: { name: 'Egypt', region: 'North Africa' },
  MA: { name: 'Morocco', region: 'North Africa' },
  VN: { name: 'Vietnam', region: 'Southeast Asia' },
  ID: { name: 'Indonesia', region: 'Southeast Asia' },
  TH: { name: 'Thailand', region: 'Southeast Asia' },
  MY: { name: 'Malaysia', region: 'Southeast Asia' },
  PH: { name: 'Philippines', region: 'Southeast Asia' },
  MM: { name: 'Myanmar', region: 'Southeast Asia' },
  KH: { name: 'Cambodia', region: 'Southeast Asia' },
  LA: { name: 'Laos', region: 'Southeast Asia' },
  KZ: { name: 'Kazakhstan', region: 'Central Asia' },
  UZ: { name: 'Uzbekistan', region: 'Central Asia' },
  KG: { name: 'Kyrgyzstan', region: 'Central Asia' },
  TJ: { name: 'Tajikistan', region: 'Central Asia' },
  CN: { name: 'China', region: 'East Asia' },
  JP: { name: 'Japan', region: 'East Asia' },
  KR: { name: 'South Korea', region: 'East Asia' },
  AE: { name: 'United Arab Emirates', region: 'Middle East' },
  SA: { name: 'Saudi Arabia', region: 'Middle East' },
  TR: { name: 'Turkey', region: 'Middle East' },
  QA: { name: 'Qatar', region: 'Middle East' },
  KW: { name: 'Kuwait', region: 'Middle East' },
  OM: { name: 'Oman', region: 'Middle East' },
  JO: { name: 'Jordan', region: 'Middle East' },
  IQ: { name: 'Iraq', region: 'Middle East' },
  PK: { name: 'Pakistan', region: 'South Asia' },
  IN: { name: 'India', region: 'South Asia' },
  BD: { name: 'Bangladesh', region: 'South Asia' },
  LK: { name: 'Sri Lanka', region: 'South Asia' },
  GB: { name: 'United Kingdom', region: 'Europe' },
  DE: { name: 'Germany', region: 'Europe' },
  FR: { name: 'France', region: 'Europe' },
  ES: { name: 'Spain', region: 'Europe' },
  IT: { name: 'Italy', region: 'Europe' },
  NL: { name: 'Netherlands', region: 'Europe' },
  BE: { name: 'Belgium', region: 'Europe' },
  PL: { name: 'Poland', region: 'Europe' },
  RU: { name: 'Russia', region: 'Europe' },
  UA: { name: 'Ukraine', region: 'Europe' },
  US: { name: 'United States', region: 'North America' },
  CA: { name: 'Canada', region: 'North America' },
  MX: { name: 'Mexico', region: 'North America' },
  BR: { name: 'Brazil', region: 'South America' },
  AU: { name: 'Australia', region: 'Oceania' },
  NZ: { name: 'New Zealand', region: 'Oceania' },
  // Africa（补齐西/中/东/南/北非）
  DZ: { name: 'Algeria', region: 'North Africa' },
  TN: { name: 'Tunisia', region: 'North Africa' },
  LY: { name: 'Libya', region: 'North Africa' },
  SD: { name: 'Sudan', region: 'North Africa' },
  BW: { name: 'Botswana', region: 'Southern Africa' },
  NA: { name: 'Namibia', region: 'Southern Africa' },
  GN: { name: 'Guinea', region: 'West Africa' },
  SL: { name: 'Sierra Leone', region: 'West Africa' },
  LR: { name: 'Liberia', region: 'West Africa' },
  GM: { name: 'Gambia', region: 'West Africa' },
  MW: { name: 'Malawi', region: 'Southern Africa' },
  MG: { name: 'Madagascar', region: 'East Africa' },
  MU: { name: 'Mauritius', region: 'East Africa' },
  DJ: { name: 'Djibouti', region: 'East Africa' },
  SO: { name: 'Somalia', region: 'East Africa' },
  ER: { name: 'Eritrea', region: 'East Africa' },
  SS: { name: 'South Sudan', region: 'East Africa' },
  MR: { name: 'Mauritania', region: 'West Africa' },
  TD: { name: 'Chad', region: 'Central Africa' },
  CF: { name: 'Central African Republic', region: 'Central Africa' },
  GQ: { name: 'Equatorial Guinea', region: 'Central Africa' },
  // Southeast Asia
  BN: { name: 'Brunei', region: 'Southeast Asia' },
  TL: { name: 'Timor-Leste', region: 'Southeast Asia' },
  // Central Asia / Caucasus / Mongolia
  TM: { name: 'Turkmenistan', region: 'Central Asia' },
  AZ: { name: 'Azerbaijan', region: 'Central Asia' },
  GE: { name: 'Georgia', region: 'Central Asia' },
  AM: { name: 'Armenia', region: 'Central Asia' },
  MN: { name: 'Mongolia', region: 'Central Asia' },
  // Latin America（主要市场）
  CL: { name: 'Chile', region: 'South America' },
  CO: { name: 'Colombia', region: 'South America' },
  PE: { name: 'Peru', region: 'South America' },
  EC: { name: 'Ecuador', region: 'South America' },
  DO: { name: 'Dominican Republic', region: 'North America' },
  GT: { name: 'Guatemala', region: 'North America' },
  PA: { name: 'Panama', region: 'North America' },
  PY: { name: 'Paraguay', region: 'South America' },
  UY: { name: 'Uruguay', region: 'South America' },
  BO: { name: 'Bolivia', region: 'South America' },
  VE: { name: 'Venezuela', region: 'South America' },
  CR: { name: 'Costa Rica', region: 'North America' },
});

export function countryInfo(code) {
  const key = typeof code === 'string' ? code.trim().toUpperCase() : '';
  return COUNTRY_TABLE[key] ?? null;
}

export function countryNameOf(code) {
  return countryInfo(code)?.name ?? null;
}

export function regionOf(code) {
  return countryInfo(code)?.region ?? null;
}

/* ------------------------------------------------------------------ */
/* 城市地名词典                                                         */
/* ------------------------------------------------------------------ */
// 覆盖任务要求的 20 个国家的主要城市；同一城市的中英文/常见拼写都列在 aliases。
// 匹配时先做去音标、小写、空白归一，再按「最早出现 + 同位置最长别名」选取。
const CITY_DATA = Object.freeze([
  // Nigeria
  ['NG', 'Lagos', ['lagos', 'ikeja', 'lekki', 'ajah', 'yaba', 'surulere', 'festac', 'victoria island', 'ikoyi', 'maryland', '拉各斯']],
  ['NG', 'Abuja', ['abuja', 'wuse', 'gwarinpa', 'kubwa', '阿布贾']],
  ['NG', 'Kano', ['kano']],
  ['NG', 'Kaduna', ['kaduna']],
  ['NG', 'Zaria', ['zaria']],
  ['NG', 'Ibadan', ['ibadan']],
  ['NG', 'Abeokuta', ['abeokuta']],
  ['NG', 'Ilorin', ['ilorin']],
  ['NG', 'Jos', ['jos']],
  ['NG', 'Enugu', ['enugu']],
  ['NG', 'Onitsha', ['onitsha']],
  ['NG', 'Nnewi', ['nnewi']],
  ['NG', 'Aba', ['aba']],
  ['NG', 'Uyo', ['uyo']],
  ['NG', 'Calabar', ['calabar']],
  ['NG', 'Port Harcourt', ['port harcourt', 'portharcourt']],
  ['NG', 'Warri', ['warri']],
  ['NG', 'Asaba', ['asaba']],
  ['NG', 'Benin City', ['benin city']],
  // Imo State（Owerri 为首府）：州名与主要城镇都要能落到 NG。
  ['NG', 'Owerri', ['owerri', 'imo state', 'imo state nigeria', 'nekede', 'ihiagwa']],
  ['NG', 'Orlu', ['orlu']],
  ['NG', 'Okigwe', ['okigwe']],
  ['NG', 'Mbaise', ['mbaise']],
  ['NG', 'Akure', ['akure']],
  ['NG', 'Makurdi', ['makurdi']],
  ['NG', 'Maiduguri', ['maiduguri']],
  ['NG', 'Sokoto', ['sokoto']],
  ['NG', 'Katsina', ['katsina']],
  ['NG', 'Bauchi', ['bauchi']],
  ['NG', 'Yola', ['yola']],
  ['NG', 'Minna', ['minna']],
  ['NG', 'Lokoja', ['lokoja']],
  ['NG', 'Osogbo', ['osogbo']],
  ['NG', 'Ado Ekiti', ['ado ekiti']],
  ['NG', 'Ilesa', ['ilesa']],
  ['NG', 'Ogbomoso', ['ogbomoso']],
  ['NG', 'Ijebu Ode', ['ijebu ode']],
  ['NG', 'Sagamu', ['sagamu']],
  // Ghana
  ['GH', 'Accra', ['accra', 'osu', 'madina', 'tema']],
  ['GH', 'Kumasi', ['kumasi']],
  ['GH', 'Tamale', ['tamale']],
  ['GH', 'Takoradi', ['takoradi']],
  ['GH', 'Cape Coast', ['cape coast']],
  ['GH', 'Sunyani', ['sunyani']],
  ['GH', 'Ho', ['ho']],
  ['GH', 'Koforidua', ['koforidua']],
  ['GH', 'Bolgatanga', ['bolgatanga']],
  ['GH', 'Wa', ['wa']],
  // Kenya
  ['KE', 'Nairobi', ['nairobi', '内罗毕']],
  ['KE', 'Mombasa', ['mombasa']],
  ['KE', 'Kisumu', ['kisumu']],
  ['KE', 'Nakuru', ['nakuru']],
  ['KE', 'Eldoret', ['eldoret']],
  ['KE', 'Thika', ['thika']],
  ['KE', 'Malindi', ['malindi']],
  ['KE', 'Nyeri', ['nyeri']],
  ['KE', 'Machakos', ['machakos']],
  ['KE', 'Naivasha', ['naivasha']],
  // Tanzania
  ['TZ', 'Dar es Salaam', ['dar es salaam', 'dar es salaam', 'dsm']],
  ['TZ', 'Dodoma', ['dodoma']],
  ['TZ', 'Arusha', ['arusha']],
  ['TZ', 'Mwanza', ['mwanza']],
  ['TZ', 'Mbeya', ['mbeya']],
  ['TZ', 'Zanzibar', ['zanzibar']],
  ['TZ', 'Morogoro', ['morogoro']],
  ['TZ', 'Tanga', ['tanga']],
  // Uganda
  ['UG', 'Kampala', ['kampala', '坎帕拉']],
  ['UG', 'Entebbe', ['entebbe']],
  ['UG', 'Jinja', ['jinja']],
  ['UG', 'Gulu', ['gulu']],
  ['UG', 'Mbarara', ['mbarara']],
  ['UG', 'Mbale', ['mbale']],
  ['UG', 'Fort Portal', ['fort portal']],
  ['UG', 'Masaka', ['masaka']],
  // South Africa
  ['ZA', 'Johannesburg', ['johannesburg', 'joburg', 'sandton', 'soweto']],
  ['ZA', 'Cape Town', ['cape town', 'kaapstad']],
  ['ZA', 'Durban', ['durban']],
  ['ZA', 'Pretoria', ['pretoria', 'tshwane']],
  ['ZA', 'Port Elizabeth', ['port elizabeth', 'gqeberha']],
  ['ZA', 'Bloemfontein', ['bloemfontein']],
  ['ZA', 'East London', ['east london']],
  ['ZA', 'Polokwane', ['polokwane']],
  ['ZA', 'Mbombela', ['mbombela', 'nelspruit']],
  ['ZA', 'Kimberley', ['kimberley']],
  // Egypt
  ['EG', 'Cairo', ['cairo', '开罗']],
  ['EG', 'Giza', ['giza']],
  ['EG', 'Alexandria', ['alexandria']],
  ['EG', 'Port Said', ['port said']],
  ['EG', 'Suez', ['suez']],
  ['EG', 'Luxor', ['luxor']],
  ['EG', 'Aswan', ['aswan']],
  ['EG', 'Ismailia', ['ismailia']],
  ['EG', 'Mansoura', ['mansoura']],
  ['EG', 'Tanta', ['tanta']],
  // Morocco
  ['MA', 'Casablanca', ['casablanca']],
  ['MA', 'Rabat', ['rabat']],
  ['MA', 'Marrakech', ['marrakech', 'marrakesh']],
  ['MA', 'Fes', ['fes', 'fez']],
  ['MA', 'Tangier', ['tangier', 'tanger']],
  ['MA', 'Agadir', ['agadir']],
  ['MA', 'Meknes', ['meknes']],
  ['MA', 'Oujda', ['oujda']],
  ['MA', 'Tetouan', ['tetouan']],
  // Côte d'Ivoire
  ['CI', 'Abidjan', ['abidjan']],
  ['CI', 'Yamoussoukro', ['yamoussoukro']],
  ['CI', 'Bouake', ['bouake', 'bouaké']],
  ['CI', 'San-Pedro', ['san pedro', 'san-pedro']],
  ['CI', 'Korhogo', ['korhogo']],
  ['CI', 'Daloa', ['daloa']],
  // Senegal
  ['SN', 'Dakar', ['dakar']],
  ['SN', 'Thies', ['thies', 'thiès']],
  ['SN', 'Saint-Louis', ['saint louis', 'saint-louis']],
  ['SN', 'Kaolack', ['kaolack']],
  ['SN', 'Ziguinchor', ['ziguinchor']],
  ['SN', 'Mbour', ['mbour']],
  // Cameroon
  ['CM', 'Douala', ['douala']],
  ['CM', 'Yaounde', ['yaounde', 'yaoundé']],
  ['CM', 'Bamenda', ['bamenda']],
  ['CM', 'Bafoussam', ['bafoussam']],
  ['CM', 'Garoua', ['garoua']],
  ['CM', 'Limbe', ['limbe']],
  ['CM', 'Kribi', ['kribi']],
  // Ethiopia
  ['ET', 'Addis Ababa', ['addis ababa', 'addis']],
  ['ET', 'Dire Dawa', ['dire dawa']],
  ['ET', 'Mekelle', ['mekelle']],
  ['ET', 'Gondar', ['gondar']],
  ['ET', 'Hawassa', ['hawassa']],
  ['ET', 'Bahir Dar', ['bahir dar']],
  ['ET', 'Adama', ['adama']],
  // Vietnam
  ['VN', 'Hanoi', ['hanoi', 'ha noi', 'hà nội', '河内', '河內']],
  ['VN', 'Hưng Yên', ['hung yen', 'hưng yên', '興安', '兴安']],
  ['VN', 'Ho Chi Minh City', ['ho chi minh city', 'ho chi minh', 'saigon', 'hcmc', 'tp hcm']],
  ['VN', 'Da Nang', ['da nang', 'đà nẵng']],
  ['VN', 'Hai Phong', ['hai phong', 'hải phòng']],
  ['VN', 'Can Tho', ['can tho', 'cần thơ']],
  ['VN', 'Hue', ['hue', 'huế']],
  ['VN', 'Nha Trang', ['nha trang']],
  ['VN', 'Bien Hoa', ['bien hoa', 'biên hòa']],
  ['VN', 'Vung Tau', ['vung tau', 'vũng tàu']],
  ['VN', 'Ha Long', ['ha long', 'hạ long']],
  // Indonesia
  ['ID', 'Jakarta', ['jakarta']],
  ['ID', 'Surabaya', ['surabaya']],
  ['ID', 'Bandung', ['bandung']],
  ['ID', 'Medan', ['medan']],
  ['ID', 'Semarang', ['semarang']],
  ['ID', 'Makassar', ['makassar']],
  ['ID', 'Palembang', ['palembang']],
  ['ID', 'Denpasar', ['denpasar']],
  ['ID', 'Yogyakarta', ['yogyakarta', 'jogja']],
  ['ID', 'Bekasi', ['bekasi']],
  ['ID', 'Tangerang', ['tangerang']],
  // Thailand
  ['TH', 'Bangkok', ['bangkok', '曼谷']],
  ['TH', 'Chiang Mai', ['chiang mai']],
  ['TH', 'Pattaya', ['pattaya']],
  ['TH', 'Phuket', ['phuket']],
  ['TH', 'Hat Yai', ['hat yai']],
  ['TH', 'Khon Kaen', ['khon kaen']],
  ['TH', 'Udon Thani', ['udon thani']],
  ['TH', 'Nakhon Ratchasima', ['nakhon ratchasima']],
  // Malaysia
  ['MY', 'Kuala Lumpur', ['kuala lumpur', 'kl']],
  ['MY', 'Penang', ['penang', 'george town']],
  ['MY', 'Johor Bahru', ['johor bahru']],
  ['MY', 'Ipoh', ['ipoh']],
  ['MY', 'Shah Alam', ['shah alam']],
  ['MY', 'Petaling Jaya', ['petaling jaya']],
  ['MY', 'Kota Kinabalu', ['kota kinabalu']],
  ['MY', 'Kuching', ['kuching']],
  ['MY', 'Malacca', ['malacca', 'melaka']],
  // Philippines
  ['PH', 'Manila', ['manila']],
  ['PH', 'Quezon City', ['quezon city']],
  ['PH', 'Makati', ['makati']],
  ['PH', 'Cebu', ['cebu']],
  ['PH', 'Davao', ['davao']],
  ['PH', 'Iloilo', ['iloilo']],
  ['PH', 'Bacolod', ['bacolod']],
  ['PH', 'Cagayan de Oro', ['cagayan de oro']],
  ['PH', 'Pasig', ['pasig']],
  ['PH', 'Taguig', ['taguig']],
  // Kazakhstan
  ['KZ', 'Almaty', ['almaty']],
  ['KZ', 'Astana', ['astana', 'nur-sultan', 'nur sultan']],
  ['KZ', 'Shymkent', ['shymkent']],
  ['KZ', 'Karaganda', ['karaganda']],
  ['KZ', 'Aktobe', ['aktobe']],
  ['KZ', 'Atyrau', ['atyrau']],
  ['KZ', 'Pavlodar', ['pavlodar']],
  ['KZ', 'Semey', ['semey']],
  // Uzbekistan
  ['UZ', 'Tashkent', ['tashkent']],
  ['UZ', 'Samarkand', ['samarkand']],
  ['UZ', 'Bukhara', ['bukhara']],
  ['UZ', 'Namangan', ['namangan']],
  ['UZ', 'Andijan', ['andijan']],
  ['UZ', 'Nukus', ['nukus']],
  ['UZ', 'Fergana', ['fergana']],
  // Kyrgyzstan
  ['KG', 'Bishkek', ['bishkek']],
  ['KG', 'Osh', ['osh']],
  ['KG', 'Jalal-Abad', ['jalal abad', 'jalal-abad']],
  ['KG', 'Karakol', ['karakol']],
  ['KG', 'Tokmok', ['tokmok']],
  // Tajikistan
  ['TJ', 'Dushanbe', ['dushanbe']],
  ['TJ', 'Khujand', ['khujand']],
  ['TJ', 'Bokhtar', ['bokhtar']],
  ['TJ', 'Kulob', ['kulob']],
  ['TJ', 'Istaravshan', ['istaravshan']],
  // China (export origin)
  ['CN', 'Beijing', ['beijing', '北京']],
  ['CN', 'Shanghai', ['shanghai', '上海']],
  ['CN', 'Guangzhou', ['guangzhou', '广州']],
  ['CN', 'Shenzhen', ['shenzhen', '深圳']],
  ['CN', 'Chengdu', ['chengdu', '成都']],
  ['CN', 'Chongqing', ['chongqing', '重庆']],
  ['CN', 'Hangzhou', ['hangzhou', '杭州']],
  ['CN', 'Wuhan', ['wuhan', '武汉']],
  ['CN', 'Xian', ['xian', "xi'an", '西安']],
  ['CN', 'Tianjin', ['tianjin', '天津']],
  // UAE / Saudi / Turkey hubs
  ['AE', 'Dubai', ['dubai', '迪拜']],
  ['AE', 'Sharjah', ['sharjah']],
  ['AE', 'Abu Dhabi', ['abu dhabi']],
  ['SA', 'Riyadh', ['riyadh']],
  ['SA', 'Jeddah', ['jeddah']],
  ['SA', 'Dammam', ['dammam']],
  ['TR', 'Istanbul', ['istanbul']],
  ['TR', 'Ankara', ['ankara']],
  ['TR', 'Izmir', ['izmir']],

  // North Africa（补齐）
  ['DZ', 'Algiers', ['algiers', 'alger', 'al-jazair']],
  ['DZ', 'Oran', ['oran']],
  ['DZ', 'Constantine', ['constantine']],
  ['DZ', 'Annaba', ['annaba']],
  ['TN', 'Tunis', ['tunis']],
  ['TN', 'Sfax', ['sfax']],
  ['TN', 'Sousse', ['sousse', 'soussa']],
  ['LY', 'Tripoli', ['tripoli']],
  ['LY', 'Benghazi', ['benghazi']],
  ['LY', 'Misrata', ['misrata']],
  ['SD', 'Khartoum', ['khartoum']],
  ['SD', 'Omdurman', ['omdurman']],
  ['SD', 'Port Sudan', ['port sudan']],
  ['SD', 'Wad Madani', ['wad madani']],
  // West Africa（补齐）
  ['GN', 'Conakry', ['conakry']],
  ['GN', 'Kankan', ['kankan']],
  ['GN', 'Nzerekore', ['nzerekore', "n'zerekore"]],
  ['SL', 'Freetown', ['freetown']],
  ['SL', 'Bo', ['bo']],
  ['SL', 'Kenema', ['kenema']],
  ['SL', 'Makeni', ['makeni']],
  ['LR', 'Monrovia', ['monrovia']],
  ['LR', 'Gbarnga', ['gbarnga']],
  ['LR', 'Buchanan', ['buchanan']],
  ['GM', 'Banjul', ['banjul']],
  ['GM', 'Serekunda', ['serekunda', 'serrekunda']],
  ['GM', 'Brikama', ['brikama']],
  ['MR', 'Nouakchott', ['nouakchott']],
  ['MR', 'Nouadhibou', ['nouadhibou']],
  ['MR', 'Rosso', ['rosso']],
  ['ML', 'Bamako', ['bamako']],
  ['ML', 'Sikasso', ['sikasso']],
  ['ML', 'Mopti', ['mopti']],
  ['BF', 'Ouagadougou', ['ouagadougou']],
  ['BF', 'Bobo-Dioulasso', ['bobo dioulasso', 'bobo-dioulasso']],
  ['BF', 'Koudougou', ['koudougou']],
  ['NE', 'Niamey', ['niamey']],
  ['NE', 'Zinder', ['zinder']],
  ['NE', 'Maradi', ['maradi']],
  ['TG', 'Lome', ['lome', 'lomé']],
  ['TG', 'Sokode', ['sokode', 'sokodé']],
  ['TG', 'Kara', ['kara']],
  ['BJ', 'Cotonou', ['cotonou']],
  ['BJ', 'Porto-Novo', ['porto novo', 'porto-novo']],
  ['BJ', 'Parakou', ['parakou']],
  // Central Africa（补齐）
  ['CD', 'Kinshasa', ['kinshasa']],
  ['CD', 'Lubumbashi', ['lubumbashi']],
  ['CD', 'Goma', ['goma']],
  ['CD', 'Mbuji-Mayi', ['mbuji mayi', 'mbuji-mayi']],
  ['CG', 'Brazzaville', ['brazzaville']],
  ['CG', 'Pointe-Noire', ['pointe noire', 'pointe-noire']],
  ['CG', 'Dolisie', ['dolisie']],
  ['GA', 'Libreville', ['libreville']],
  ['GA', 'Port-Gentil', ['port gentil', 'port-gentil']],
  ['GA', 'Franceville', ['franceville']],
  ['TD', "N'Djamena", ["n'djamena", 'ndjamena']],
  ['TD', 'Moundou', ['moundou']],
  ['TD', 'Sarh', ['sarh']],
  ['CF', 'Bangui', ['bangui']],
  ['CF', 'Bimbo', ['bimbo']],
  ['CF', 'Berberati', ['berberati', 'berbérati']],
  ['GQ', 'Malabo', ['malabo']],
  ['GQ', 'Bata', ['bata']],
  ['GQ', 'Oyala', ['oyala']],
  // East Africa（补齐）
  ['RW', 'Kigali', ['kigali']],
  ['RW', 'Butare', ['butare', 'huye']],
  ['RW', 'Gisenyi', ['gisenyi']],
  ['BI', 'Bujumbura', ['bujumbura']],
  ['BI', 'Gitega', ['gitega']],
  ['BI', 'Ngozi', ['ngozi']],
  ['MG', 'Antananarivo', ['antananarivo', 'tananarive']],
  ['MG', 'Toamasina', ['toamasina', 'tamatave']],
  ['MG', 'Antsirabe', ['antsirabe']],
  ['MU', 'Port Louis', ['port louis']],
  ['MU', 'Beau Bassin', ['beau bassin']],
  ['MU', 'Curepipe', ['curepipe']],
  ['DJ', 'Djibouti', ['djibouti', 'djibouti city']],
  ['DJ', 'Ali Sabieh', ['ali sabieh']],
  ['DJ', 'Tadjoura', ['tadjoura']],
  ['SO', 'Mogadishu', ['mogadishu', 'muqdisho']],
  ['SO', 'Hargeisa', ['hargeisa']],
  ['SO', 'Bosaso', ['bosaso']],
  ['ER', 'Asmara', ['asmara']],
  ['ER', 'Keren', ['keren']],
  ['ER', 'Massawa', ['massawa', 'massaua']],
  ['SS', 'Juba', ['juba']],
  ['SS', 'Wau', ['wau']],
  ['SS', 'Malakal', ['malakal']],
  // Southern Africa（补齐）
  ['BW', 'Gaborone', ['gaborone']],
  ['BW', 'Francistown', ['francistown']],
  ['BW', 'Maun', ['maun']],
  ['NA', 'Windhoek', ['windhoek']],
  ['NA', 'Walvis Bay', ['walvis bay']],
  ['NA', 'Swakopmund', ['swakopmund']],
  ['MW', 'Lilongwe', ['lilongwe']],
  ['MW', 'Blantyre', ['blantyre']],
  ['MW', 'Mzuzu', ['mzuzu']],
  ['ZM', 'Lusaka', ['lusaka']],
  ['ZM', 'Kitwe', ['kitwe']],
  ['ZM', 'Ndola', ['ndola']],
  ['ZW', 'Harare', ['harare']],
  ['ZW', 'Bulawayo', ['bulawayo']],
  ['ZW', 'Mutare', ['mutare']],
  ['MZ', 'Maputo', ['maputo']],
  ['MZ', 'Beira', ['beira']],
  ['MZ', 'Nampula', ['nampula']],
  ['AO', 'Luanda', ['luanda']],
  ['AO', 'Benguela', ['benguela']],
  ['AO', 'Huambo', ['huambo']],
  // Southeast Asia（补齐）
  ['MM', 'Yangon', ['yangon', 'rangoon']],
  ['MM', 'Mandalay', ['mandalay']],
  ['MM', 'Naypyidaw', ['naypyidaw', 'nay pyi taw']],
  ['KH', 'Phnom Penh', ['phnom penh']],
  ['KH', 'Siem Reap', ['siem reap']],
  ['KH', 'Sihanoukville', ['sihanoukville', 'kampong som']],
  ['LA', 'Vientiane', ['vientiane']],
  ['LA', 'Luang Prabang', ['luang prabang']],
  ['LA', 'Pakse', ['pakse']],
  ['BN', 'Bandar Seri Begawan', ['bandar seri begawan']],
  ['BN', 'Kuala Belait', ['kuala belait']],
  ['BN', 'Seria', ['seria']],
  ['TL', 'Dili', ['dili']],
  ['TL', 'Baucau', ['baucau']],
  ['TL', 'Maliana', ['maliana']],
  // Central Asia / Caucasus / Mongolia（补齐）
  ['TM', 'Ashgabat', ['ashgabat', 'ashkhabad']],
  ['TM', 'Turkmenabat', ['turkmenabat']],
  ['TM', 'Dashoguz', ['dashoguz']],
  ['AZ', 'Baku', ['baku']],
  ['AZ', 'Ganja', ['ganja']],
  ['AZ', 'Sumqayit', ['sumqayit', 'sumgait']],
  ['GE', 'Tbilisi', ['tbilisi']],
  ['GE', 'Batumi', ['batumi']],
  ['GE', 'Kutaisi', ['kutaisi']],
  ['AM', 'Yerevan', ['yerevan', 'erevan']],
  ['AM', 'Gyumri', ['gyumri']],
  ['AM', 'Vanadzor', ['vanadzor']],
  ['MN', 'Ulaanbaatar', ['ulaanbaatar', 'ulan bator']],
  ['MN', 'Erdenet', ['erdenet']],
  ['MN', 'Darkhan', ['darkhan']],
  // Latin America（主要市场）
  ['MX', 'Mexico City', ['mexico city', 'ciudad de mexico', 'cdmx']],
  ['MX', 'Guadalajara', ['guadalajara']],
  ['MX', 'Monterrey', ['monterrey']],
  ['MX', 'Tijuana', ['tijuana']],
  ['MX', 'Puebla', ['puebla']],
  ['BR', 'Sao Paulo', ['sao paulo', 'são paulo']],
  ['BR', 'Rio de Janeiro', ['rio de janeiro']],
  ['BR', 'Belo Horizonte', ['belo horizonte']],
  ['BR', 'Brasilia', ['brasilia', 'brasília']],
  ['BR', 'Curitiba', ['curitiba']],
  ['BR', 'Salvador', ['salvador']],
  ['CL', 'Santiago', ['santiago', 'santiago de chile']],
  ['CL', 'Valparaiso', ['valparaiso', 'valparaíso']],
  ['CL', 'Concepcion', ['concepcion', 'concepción']],
  ['CO', 'Bogota', ['bogota', 'bogotá']],
  ['CO', 'Medellin', ['medellin', 'medellín']],
  ['CO', 'Barranquilla', ['barranquilla']],
  ['CO', 'Cali', ['cali']],
  ['PE', 'Lima', ['lima']],
  ['PE', 'Arequipa', ['arequipa']],
  ['PE', 'Trujillo', ['trujillo']],
  ['EC', 'Quito', ['quito']],
  ['EC', 'Guayaquil', ['guayaquil']],
  ['EC', 'Cuenca', ['cuenca']],
  ['DO', 'Santo Domingo', ['santo domingo']],
  ['DO', 'Santiago de los Caballeros', ['santiago de los caballeros']],
  ['DO', 'Punta Cana', ['punta cana']],
  ['GT', 'Guatemala City', ['guatemala city', 'ciudad de guatemala']],
  ['GT', 'Quetzaltenango', ['quetzaltenango', 'xela']],
  ['GT', 'Escuintla', ['escuintla']],
  ['PA', 'Panama City', ['panama city', 'ciudad de panama', 'panamá city']],
  ['PA', 'Colon', ['colon', 'colón']],
  ['PA', 'David', ['david']],
  ['PY', 'Asuncion', ['asuncion', 'asunción']],
  ['PY', 'Ciudad del Este', ['ciudad del este']],
  ['PY', 'Encarnacion', ['encarnacion', 'encarnación']],
  ['UY', 'Montevideo', ['montevideo']],
  ['UY', 'Salto', ['salto']],
  ['UY', 'Punta del Este', ['punta del este']],
  ['BO', 'La Paz', ['la paz']],
  ['BO', 'Santa Cruz', ['santa cruz', 'santa cruz de la sierra']],
  ['BO', 'Cochabamba', ['cochabamba']],
  ['VE', 'Caracas', ['caracas']],
  ['VE', 'Maracaibo', ['maracaibo']],
  ['VE', 'Valencia', ['valencia']],
  ['CR', 'San Jose', ['san jose', 'san josé']],
  ['CR', 'Alajuela', ['alajuela']],
  ['CR', 'Cartago', ['cartago']],
  // 常见城市名消歧（避免短别名在 vanity slug 里误命中其他国家）
  ['ID', 'Batam', ['batam']],
  ['PK', 'Karachi', ['karachi']],
  ['SA', 'Jubail', ['jubail']],
]);

const CITIES = CITY_DATA.map(([countryCode, city, aliases]) => ({ countryCode, city, aliases }));

/* ------------------------------------------------------------------ */
/* 文本归一与匹配                                                       */
/* ------------------------------------------------------------------ */

/** 去音标、小写、空白归一，便于城市/国家名匹配。 */
export function normalizeForMatch(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const TERM_PATTERNS = new Map();

function latinTermPattern(term) {
  let pattern = TERM_PATTERNS.get(term);
  if (!pattern) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern = new RegExp(`(^|[^a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    TERM_PATTERNS.set(term, pattern);
  }
  return pattern;
}

/** 大小写不敏感的「整词」匹配；中文按子串匹配。返回首次出现下标或 -1。 */
export function findTerm(haystack, term) {
  if (typeof haystack !== 'string' || typeof term !== 'string' || term === '') return -1;
  if (/[㐀-鿿]/.test(term)) return haystack.indexOf(term);
  const match = latinTermPattern(term).exec(haystack);
  if (!match) return -1;
  return match.index + match[1].length;
}

/* ------------------------------------------------------------------ */
/* Facebook 界面文案（不能当作地名）                                    */
/* ------------------------------------------------------------------ */
// 主页抽取会把 div[dir=auto] 的界面文案也当简介行（如越南语 "Bộ sưu tập"）。
// 这些行归一化后可能命中很短的城市别名（"Bộ" → "bo" → Sierra Leone 的 Bo），
// 因此城市匹配前先剔除已知界面文案；inferCountry 另有「地点线索」分段过滤。

const UI_LABEL_PHRASES = Object.freeze([
  // Vietnamese
  'Bộ sưu tập', 'Ảnh', 'Bạn bè', 'Xem tất cả', 'Thêm', 'Chỉnh sửa', 'Giới thiệu',
  'Tất cả', 'Bạn chung', 'Trang cá nhân', 'Trang chủ', 'Tin nhắn', 'Thông báo',
  'Tìm kiếm', 'Cài đặt', 'Đăng xuất', 'Video', 'Nhóm', 'Sự kiện', 'Quà tặng',
  // English / French chrome
  'Collections', 'Photos', 'Friends', 'See all', 'Add', 'Edit', 'Intro', 'About',
  'Posts', 'Videos', 'Reels', 'Home', 'Messages', 'Notifications', 'Search',
  'Settings', 'Log out', 'Like', 'Comment', 'Share', 'Follow', 'Following',
  'Message', 'More', 'Publications', 'Amis', 'Modifier', 'À propos',
  // Chinese
  '商务', '照片', '朋友', '查看全部', '编辑', '简介', '全部', '主页', '消息', '通知',
  '搜索', '设置', '退出', '点赞', '评论', '分享', '关注', '更多', '收藏', '相册',
]);

const UI_LABEL_NORMALIZED = new Set(
  UI_LABEL_PHRASES.map((phrase) => normalizeForMatch(phrase)).filter(Boolean),
);
const UI_LABEL_LATIN_PATTERN = new RegExp(
  `(^|[^a-z0-9])(?:${UI_LABEL_PHRASES
    .map((phrase) => normalizeForMatch(phrase))
    .filter((phrase) => phrase && !/[㐀-鿿]/.test(phrase))
    .sort((a, b) => b.length - a.length)
    .map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ +/g, '\\s+'))
    .join('|')})(?![a-z0-9])`,
  'g',
);
const UI_LABEL_CJK = Object.freeze(UI_LABEL_PHRASES.filter((phrase) => /[㐀-鿿]/.test(phrase)));

/** 从已归一化的文本里去掉界面文案，避免 "Bộ sưu tập" 里的 bo 命中 Bo。 */
function stripUiLabels(normalizedText) {
  let out = String(normalizedText ?? '');
  for (const label of UI_LABEL_CJK) out = out.split(label).join(' ');
  return out.replace(UI_LABEL_LATIN_PATTERN, (match, prefix) => prefix).replace(/\s+/g, ' ').trim();
}

/** 整行就是界面文案（而非地点）。 */
function isUiLabelSegment(segment) {
  const normalized = normalizeForMatch(segment);
  return normalized === '' || UI_LABEL_NORMALIZED.has(normalized);
}

/* ------------------------------------------------------------------ */
/* 国家名称                                                             */
/* ------------------------------------------------------------------ */

const COUNTRY_ALIASES = Object.freeze({
  nigeria: 'NG', naija: 'NG',
  ghana: 'GH',
  'ivory coast': 'CI', "cote d'ivoire": 'CI', 'cote divoire': 'CI',
  senegal: 'SN',
  benin: 'BJ', togo: 'TG', 'burkina faso': 'BF', mali: 'ML', niger: 'NE',
  cameroon: 'CM', cameroun: 'CM',
  'dr congo': 'CD', 'democratic republic of the congo': 'CD', congo: 'CG', gabon: 'GA',
  kenya: 'KE', tanzania: 'TZ', uganda: 'UG', ethiopia: 'ET', rwanda: 'RW', burundi: 'BI',
  'south africa': 'ZA', rsa: 'ZA', mozambique: 'MZ', zambia: 'ZM', zimbabwe: 'ZW', angola: 'AO',
  egypt: 'EG', masr: 'EG', morocco: 'MA',
  vietnam: 'VN', 'viet nam': 'VN',
  indonesia: 'ID', thailand: 'TH', malaysia: 'MY', philippines: 'PH', pilipinas: 'PH',
  myanmar: 'MM', cambodia: 'KH', laos: 'LA',
  kazakhstan: 'KZ', uzbekistan: 'UZ', kyrgyzstan: 'KG', kirgizstan: 'KG', tajikistan: 'TJ',
  china: 'CN', prc: 'CN', japan: 'JP', 'south korea': 'KR', korea: 'KR',
  uae: 'AE', emirates: 'AE', 'united arab emirates': 'AE',
  'saudi arabia': 'SA', ksa: 'SA', turkey: 'TR', turkiye: 'TR',
  qatar: 'QA', kuwait: 'KW', oman: 'OM', jordan: 'JO', iraq: 'IQ',
  pakistan: 'PK', india: 'IN', bangladesh: 'BD', 'sri lanka': 'LK',
  'united kingdom': 'GB', uk: 'GB', germany: 'DE', france: 'FR', spain: 'ES',
  italy: 'IT', netherlands: 'NL', belgium: 'BE', poland: 'PL', russia: 'RU', ukraine: 'UA',
  'united states': 'US', usa: 'US', canada: 'CA', mexico: 'MX', brazil: 'BR',
  australia: 'AU', 'new zealand': 'NZ',
  // Africa（补齐）
  algeria: 'DZ', algerie: 'DZ',
  tunisia: 'TN', tunisie: 'TN',
  libya: 'LY', libye: 'LY',
  sudan: 'SD', soudan: 'SD',
  botswana: 'BW', namibia: 'NA',
  guinea: 'GN', guinee: 'GN',
  'sierra leone': 'SL', liberia: 'LR',
  gambia: 'GM', 'the gambia': 'GM',
  malawi: 'MW', madagascar: 'MG',
  mauritius: 'MU', 'ile maurice': 'MU',
  djibouti: 'DJ', somalia: 'SO', eritrea: 'ER',
  'south sudan': 'SS', 'soudan du sud': 'SS',
  mauritania: 'MR', mauritanie: 'MR',
  chad: 'TD', tchad: 'TD',
  'central african republic': 'CF', 'republique centrafricaine': 'CF',
  'equatorial guinea': 'GQ', 'guinee equatoriale': 'GQ',
  // Southeast Asia
  brunei: 'BN', 'brunei darussalam': 'BN',
  'timor-leste': 'TL', 'timor leste': 'TL', 'east timor': 'TL',
  // Central Asia / Caucasus / Mongolia
  turkmenistan: 'TM', azerbaijan: 'AZ', azerbaidjan: 'AZ',
  georgia: 'GE', georgie: 'GE', armenia: 'AM', armenie: 'AM', mongolia: 'MN', mongolie: 'MN',
  // Latin America
  chile: 'CL', chili: 'CL', colombia: 'CO', colombie: 'CO',
  peru: 'PE', perou: 'PE', ecuador: 'EC', equateur: 'EC',
  'dominican republic': 'DO', 'republique dominicaine': 'DO',
  guatemala: 'GT', panama: 'PA', paraguay: 'PY', uruguay: 'UY',
  bolivia: 'BO', bolivie: 'BO', venezuela: 'VE', 'costa rica': 'CR',
  '尼日利亚': 'NG', '加纳': 'GH', '肯尼亚': 'KE', '坦桑尼亚': 'TZ', '乌干达': 'UG',
  '南非': 'ZA', '埃及': 'EG', '摩洛哥': 'MA', '科特迪瓦': 'CI', '塞内加尔': 'SN',
  '喀麦隆': 'CM', '埃塞俄比亚': 'ET', '越南': 'VN', '印尼': 'ID', '印度尼西亚': 'ID',
  '泰国': 'TH', '马来西亚': 'MY', '菲律宾': 'PH', '哈萨克斯坦': 'KZ', '乌兹别克斯坦': 'UZ',
  '吉尔吉斯斯坦': 'KG', '塔吉克斯坦': 'TJ', '中国': 'CN', '阿联酋': 'AE', '沙特': 'SA',
  '土耳其': 'TR',
});

/** 从文本里识别最早出现的国家名；识别不到返回 null。 */
export function detectCountryName(rawText) {
  const text = normalizeForMatch(rawText);
  if (text === '') return null;
  let best = null;
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
    const index = findTerm(text, alias);
    if (index === -1) continue;
    if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
      best = { index, alias, countryCode: code };
    }
  }
  return best ? { countryCode: best.countryCode, alias: best.alias } : null;
}

/** 城市词典：返回最早出现（同位置取最长别名）的一条。 */
export function detectCity(rawText) {
  const text = stripUiLabels(normalizeForMatch(rawText));
  if (text === '') return null;
  let best = null;
  for (const entry of CITIES) {
    for (const alias of entry.aliases) {
      const needle = normalizeForMatch(alias);
      const index = findTerm(text, needle);
      if (index === -1) continue;
      if (!best || index < best.index || (index === best.index && needle.length > best.alias.length)) {
        best = { index, alias: needle, entry };
      }
    }
  }
  if (!best) return null;
  return { countryCode: best.entry.countryCode, city: best.entry.city, alias: best.alias };
}

/** 城市或国家名；城市优先（更具体）。 */
export function detectLocation(rawText) {
  const city = detectCity(rawText);
  if (city) return { countryCode: city.countryCode, city: city.city, kind: 'city' };
  const country = detectCountryName(rawText);
  if (country) return { countryCode: country.countryCode, city: null, kind: 'country' };
  return null;
}

/**
 * 主页 vanity slug 专用的保守匹配：只接受「整词」命中（slug 里的
 * lagos-autos → 归一为 "lagos autos" 能命中 lagos），不再做裸子串匹配。
 * 这样 "lagosautosmotors" 这类把地名嵌进任意单词的 slug 不会误判国家；
 * 仍只接受长度 ≥4 的别名，降低 "wa"/"ho" 这类短词造成的误命中。
 */
export function detectLocationLoose(rawText) {
  const text = stripUiLabels(normalizeForMatch(rawText));
  if (text === '') return null;
  let best = null;
  for (const entry of CITIES) {
    for (const alias of entry.aliases) {
      const needle = normalizeForMatch(alias);
      if (needle.length < 4 && !/[㐀-鿿]/.test(needle)) continue;
      const index = findTerm(text, needle);
      if (index === -1) continue;
      if (!best || index < best.index || (index === best.index && needle.length > best.alias.length)) {
        best = { index, alias: needle, countryCode: entry.countryCode, city: entry.city };
      }
    }
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) {
    const needle = normalizeForMatch(alias);
    if (needle.length < 4 && !/[㐀-鿿]/.test(needle)) continue;
    const index = findTerm(text, needle);
    if (index === -1) continue;
    if (!best || index < best.index || (index === best.index && needle.length > best.alias.length)) {
      best = { index, alias: needle, countryCode: code, city: null };
    }
  }
  if (!best) return null;
  return {
    countryCode: best.countryCode,
    city: best.city,
    kind: best.city ? 'city' : 'country',
  };
}

/* ------------------------------------------------------------------ */
/* 简介分段的地点线索                                                   */
/* ------------------------------------------------------------------ */

// 主页头部是若干 dir=auto 行拼起来的（extractProfileHeader 用 " · " 连接）。
// 只有带地点线索、逗号分隔地名、或整段基本就是地名时才当作 location；
// 单纯出现 "Bo" 的界面文案（Bộ sưu tập）不会被当成塞拉利昂的 Bo。
const LOCATION_CUE = /(?:\bin\b|lives?\s+in|from|located\s+in|based\s+in|address|住在|来自|位于|所在地|现居|常驻|家在)/i;
const PLACE_SEPARATOR = /[,，、]/;
const PLACE_SUFFIX = /(?:\s+(?:state|province|city|county|region)\b|\s*(?:省|市|州|区|县|镇)$)/i;

function splitProfileSegments(rawText) {
  return String(rawText ?? '')
    .split(/\s*[·•\n]+\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function isLocationSegment(segment) {
  const text = String(segment ?? '').trim();
  if (text === '' || isUiLabelSegment(text)) return false;
  if (LOCATION_CUE.test(text) || PLACE_SEPARATOR.test(text)) return true;

  const city = detectCity(text);
  const country = city ? null : detectCountryName(text);
  const match = city ?? country;
  if (!match) return false;

  const aliasLength = normalizeForMatch(match.alias).length;
  const textLength = normalizeForMatch(text).length || 1;
  // 长地名的整词命中已经足够明确；短别名（bo/wa/ho…）必须整段就是地名或带州/省/市后缀。
  return aliasLength >= 4 || aliasLength / textLength >= 0.6 || (city && PLACE_SUFFIX.test(text));
}

/* ------------------------------------------------------------------ */
/* 电话区号                                                             */
/* ------------------------------------------------------------------ */

const CALLING_CODES = Object.freeze({
  234: 'NG', 233: 'GH', 225: 'CI', 221: 'SN', 229: 'BJ', 228: 'TG', 226: 'BF', 223: 'ML', 227: 'NE',
  237: 'CM', 243: 'CD', 242: 'CG', 241: 'GA',
  254: 'KE', 255: 'TZ', 256: 'UG', 251: 'ET', 250: 'RW', 257: 'BI',
  27: 'ZA', 258: 'MZ', 260: 'ZM', 263: 'ZW', 244: 'AO', 20: 'EG', 212: 'MA',
  84: 'VN', 62: 'ID', 66: 'TH', 60: 'MY', 63: 'PH', 95: 'MM', 855: 'KH', 856: 'LA',
  7: 'KZ', 998: 'UZ', 996: 'KG', 992: 'TJ',
  86: 'CN', 81: 'JP', 82: 'KR',
  971: 'AE', 966: 'SA', 90: 'TR', 974: 'QA', 965: 'KW', 968: 'OM', 962: 'JO', 964: 'IQ',
  92: 'PK', 91: 'IN', 880: 'BD', 94: 'LK',
  44: 'GB', 49: 'DE', 33: 'FR', 34: 'ES', 39: 'IT', 31: 'NL', 32: 'BE', 48: 'PL',
  380: 'UA', 1: 'US', 61: 'AU', 64: 'NZ',
  213: 'DZ', 216: 'TN', 218: 'LY', 249: 'SD', 267: 'BW', 264: 'NA',
  224: 'GN', 232: 'SL', 231: 'LR', 220: 'GM', 265: 'MW', 261: 'MG', 230: 'MU',
  253: 'DJ', 252: 'SO', 291: 'ER', 211: 'SS', 222: 'MR', 235: 'TD', 236: 'CF', 240: 'GQ',
  673: 'BN', 670: 'TL',
  993: 'TM', 994: 'AZ', 995: 'GE', 374: 'AM', 976: 'MN',
  56: 'CL', 57: 'CO', 51: 'PE', 593: 'EC', 502: 'GT', 507: 'PA',
  595: 'PY', 598: 'UY', 591: 'BO', 58: 'VE', 506: 'CR',
});

// 本地号码前缀只在文本里出现「电话/WhatsApp/联系」等标签时启用，避免把价格误判成号码。
// allowUnlabeled 的前缀还允许在「主页简介」这类结构化字段里无标签出现（尼日利亚
// 资料页常把 0813…/0803… 直接写在简介行），但仍要求号码是独立 token 且长度/前缀
// 完全匹配，避免把任意数字串当成电话。
const LOCAL_PHONE_PREFIXES = Object.freeze([
  { countryCode: 'NG', pattern: /^0(?:70|71|80|81|90|91)\d{8}$/, allowUnlabeled: true },
  { countryCode: 'GH', pattern: /^0(?:20|23|24|26|27|50|54|55|56|57|59)\d{7}$/, allowUnlabeled: false },
  // 越南手机：09 号段（0 + 9 + 8 位）允许在简介/电话字段无标签出现，与任务
  // 明确要求的 09xxxxxxxx 对齐；03/07/08 号段仅在带电话标签时识别。05x 与加纳
  // 050/054–059 重叠，无标签时不收。+84 国际号码不受影响。
  { countryCode: 'VN', pattern: /^09\d{8}$/, allowUnlabeled: true },
  { countryCode: 'VN', pattern: /^0(?:3[2-9]|7[0-9]|8[1-9])\d{7}$/, allowUnlabeled: false },
]);

const PHONE_LABEL = /(?:phone|call|whatsapp|wa\.me|tel|mobile|contact|hotline|电话|手机|联系|微信)/i;
const PHONE_TOKEN = /(?:\+|00)?\d(?:[\d\s().-]{5,20}\d)/g;

function collectPhoneTokens(text) {
  const tokens = [];
  for (const match of text.matchAll(PHONE_TOKEN)) {
    tokens.push({ token: match[0], index: match.index ?? 0 });
  }
  return tokens;
}

/** 号码前后不能紧贴字母/数字，防止从长数字串或 ID 里截出「像电话」的子串。 */
function isStandaloneToken(text, token, index) {
  const before = index > 0 ? text[index - 1] : '';
  const after = index + token.length < text.length ? text[index + token.length] : '';
  return !/[0-9A-Za-z]/.test(before) && !/[0-9A-Za-z]/.test(after);
}

/**
 * 识别文本中的电话区号。
 * 返回 { countryCode, confidence, phone }；识别不到返回 null。
 * 国际号码使用 +<code> / 00<code>；尼日利亚/加纳的本地 0xxx 号码默认需要电话标签，
 * 只有 allowUnlabeledLocal=true（主页简介）时尼日利亚本地号码可无标签出现。
 */
export function detectPhoneCountry(rawText, { allowUnlabeledLocal = false } = {}) {
  const text = String(rawText ?? '');
  if (text.trim() === '') return null;

  const intl = /(?:\+|00)\s*(\d{1,3})[\s\-().]*(\d[\d\s\-().]{5,14}\d)/g;
  let match;
  while ((match = intl.exec(text)) !== null) {
    const code = match[1];
    const countryCode = CALLING_CODES[code] ?? CALLING_CODES[code.replace(/^0+/, '')];
    if (!countryCode) continue;
    const digits = `${match[1]}${match[2]}`.replace(/\D/g, '');
    return { countryCode, confidence: 0.9, phone: `+${digits}` };
  }

  // wa.me/<digits> 视作国际号码。
  const wa = /wa\.me\/(\d{7,15})/i.exec(text);
  if (wa) {
    for (const [code, countryCode] of Object.entries(CALLING_CODES)) {
      if (wa[1].startsWith(code) && wa[1].length > code.length + 5) {
        return { countryCode, confidence: 0.85, phone: `+${wa[1]}` };
      }
    }
  }

  const hasLabel = PHONE_LABEL.test(text);
  for (const { token, index } of collectPhoneTokens(text)) {
    const digits = token.replace(/\D/g, '');
    for (const entry of LOCAL_PHONE_PREFIXES) {
      if (!entry.pattern.test(digits)) continue;
      if (hasLabel) {
        return { countryCode: entry.countryCode, confidence: 0.78, phone: digits };
      }
      if (allowUnlabeledLocal && entry.allowUnlabeled && isStandaloneToken(text, token, index)) {
        return { countryCode: entry.countryCode, confidence: 0.72, phone: digits };
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 币种                                                                 */
/* ------------------------------------------------------------------ */

// 顺序即同位置时的优先级；match 用全局正则找最早出现的下标。
const CURRENCY_PATTERNS = Object.freeze([
  ['NGN', /₦|\bngn\b|\bnaira\b|\bN(?=[\d.,])/i],
  ['GHS', /₵|\bghs\b|\bcedis?\b/i],
  ['KES', /\bkshs?\b|\bkes\b/i],
  ['TZS', /\btshs?\b|\btzs\b/i],
  ['UGX', /\bushs?\b|\bugx\b/i],
  ['ZAR', /\bzar\b|\brands?\b/i],
  ['EGP', /\begp\b|e£|جنيه/i],
  ['MAD', /\bdirhams?\b|\bmad\s*\d|\d\s*mad\b/i],
  ['XOF', /\bxof\b|\bfcfa\b|\bcfa\b/i],
  ['XAF', /\bxaf\b/i],
  ['VND', /₫|\bvnd\b/i],
  ['IDR', /\bidr\b|\brp\b|\brupiah\b/i],
  ['THB', /฿|\bthb\b|\bbaht\b/i],
  ['MYR', /\bmyr\b|\brm\b|\bringgit\b/i],
  ['PHP', /₱|\bphp\b|\bpesos?\b/i],
  ['KZT', /₸|\bkzt\b|\btenge\b/i],
  ['UZS', /\buzs\b|\bso.?m\b/i],
  ['KGS', /\bkgs\b|\bsom\b/i],
  ['TJS', /\btjs\b|\bsomoni\b/i],
  ['CNY', /¥|\bcny\b|\brmb\b|人民币|元|万/i],
  ['AED', /\baed\b|\bdhs\b/i],
  ['SAR', /\bsar\b|\briyals?\b/i],
  ['USD', /us\$|\$|\busd\b|\bdollars?\b/i],
  ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i],
]);

const CURRENCY_COUNTRY = Object.freeze({
  NGN: { countryCode: 'NG', region: null, confidence: 0.55 },
  GHS: { countryCode: 'GH', region: null, confidence: 0.55 },
  KES: { countryCode: 'KE', region: null, confidence: 0.55 },
  TZS: { countryCode: 'TZ', region: null, confidence: 0.55 },
  UGX: { countryCode: 'UG', region: null, confidence: 0.55 },
  ZAR: { countryCode: 'ZA', region: null, confidence: 0.55 },
  EGP: { countryCode: 'EG', region: null, confidence: 0.55 },
  MAD: { countryCode: 'MA', region: null, confidence: 0.55 },
  // XOF 横跨多个西非国家，只能定位到区域，不能猜国家。
  XOF: { countryCode: null, region: 'West Africa', confidence: 0.4 },
  XAF: { countryCode: null, region: 'Central Africa', confidence: 0.4 },
  VND: { countryCode: 'VN', region: null, confidence: 0.55 },
  IDR: { countryCode: 'ID', region: null, confidence: 0.55 },
  THB: { countryCode: 'TH', region: null, confidence: 0.55 },
  MYR: { countryCode: 'MY', region: null, confidence: 0.55 },
  PHP: { countryCode: 'PH', region: null, confidence: 0.55 },
  KZT: { countryCode: 'KZ', region: null, confidence: 0.55 },
  UZS: { countryCode: 'UZ', region: null, confidence: 0.55 },
  KGS: { countryCode: 'KG', region: null, confidence: 0.55 },
  TJS: { countryCode: 'TJ', region: null, confidence: 0.55 },
  CNY: { countryCode: 'CN', region: null, confidence: 0.5 },
  AED: { countryCode: 'AE', region: null, confidence: 0.5 },
  SAR: { countryCode: 'SA', region: null, confidence: 0.5 },
  USD: { countryCode: null, region: null, confidence: 0 },
  EUR: { countryCode: null, region: null, confidence: 0 },
  GBP: { countryCode: null, region: null, confidence: 0 },
});

/** 返回文本中最早出现的币种（{currency,index}）或 null。 */
export function detectCurrency(rawText) {
  const text = String(rawText ?? '');
  if (text.trim() === '') return null;
  let best = null;
  for (const [currency, pattern] of CURRENCY_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    const global = new RegExp(pattern.source, flags);
    const match = global.exec(text);
    if (!match) continue;
    if (!best || match.index < best.index) best = { currency, index: match.index };
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* 语言                                                                 */
/* ------------------------------------------------------------------ */

const ENGLISH_WORDS = /\b(?:the|and|for|with|this|that|from|car|cars|price|available|selling|buy|sell|used|new)\b/i;
const FRENCH_WORDS = /\b(?:voiture|vendre|prix|avec|pour|neuf|occasion|bonjour|merci|disponible)\b/i;
const INDONESIAN_WORDS = /\b(?:mobil|kendaraan|dengan|yang|tersedia|murah|biaya)\b/i;
const MALAY_WORDS = /\b(?:kereta|kenderaan|boleh|hubungi|tempah)\b/i;
const FILIPINO_WORDS = /\b(?:kotse|bibili|magkano|presyo|segunda mano|sasakyan)\b/i;
const SWAHILI_WORDS = /\b(?:gari|bei|nauza|tafadhali|inauzwa|gani)\b/i;

// 越南语专用文字：
//   - 基础字母 ă đ ơ ư 基本只用于越南语（â ê ô 同时是法语/葡语基础字母，不计入，
//     以免 "Hôtel" 之类被判成越南语）；
//   - 带声调元音 ạ ả ấ ầ … ự ỳ 这类「双重变音/下点」组合在拉丁字母语言里只出现在越南语。
// 任一项命中即为 vi；普通拉丁姓名（José、François、João、Müller）不会命中。
const VN_UNIQUE_BASE = /[ăđơư]/i;
const VN_TONE_VOWEL = /[ạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i;

/**
 * 从文字系统识别越南语。返回 { language:'vi', countryCode:'VN', region, confidence, strength }。
 *
 * strength=2：出现 ă/đ/ơ/ư，或 ≥2 个不同的越南语声调元音（姓名/简介/帖子都足够强）；
 * strength=1：只出现 1 个越南语声调元音（仍很可能是越南语，但保守处理）。
 * 这是纯文字信号，不读上下文；调用方（inferCountry）按字段决定是否升级为国家。
 */
export function detectVietnameseScript(rawText) {
  const text = String(rawText ?? '').normalize('NFC');
  if (text.trim() === '') return null;

  const hasUniqueBase = VN_UNIQUE_BASE.test(text);
  const tones = new Set();
  for (const char of text) {
    if (VN_TONE_VOWEL.test(char)) tones.add(char.toLowerCase());
  }
  if (!hasUniqueBase && tones.size === 0) return null;

  const strength = hasUniqueBase || tones.size >= 2 ? 2 : 1;
  return {
    language: 'vi',
    countryCode: 'VN',
    region: 'Southeast Asia',
    confidence: strength >= 2 ? 0.66 : 0.6,
    strength,
  };
}

/**
 * 语言识别（启发式）。返回 { language, countryCode, region, confidence }。
 *
 * 语言/文字只作为区域级弱信号，**不直接定国家**：泰文可能来自泰国也可能来自
 * 跨境卖家，中文/越南文/阿姆哈拉文同理。countryCode 恒为 null，只给 region；
 * 需要国家时必须另有主页地址、城市、电话区号、币种等明确信号。
 *
 * 唯一例外在 inferCountry：越南语文字（尤其姓名）几乎只对应 VN，会额外用
 * detectVietnameseScript 产出 language 级国家候选；本函数仍保持只给 region 的契约。
 */
export function detectLanguage(rawText) {
  const text = String(rawText ?? '');
  if (text.trim() === '') return null;

  if (/[฀-๿]/.test(text)) return { language: 'th', countryCode: null, region: 'Southeast Asia', confidence: 0.4 };
  if (/[ሀ-፿]/.test(text)) return { language: 'am', countryCode: null, region: 'East Africa', confidence: 0.4 };
  if (/[؀-ۿ]/.test(text)) return { language: 'ar', countryCode: null, region: null, confidence: 0.35 };
  if (/[Ѐ-ӿ]/.test(text)) return { language: 'ru', countryCode: null, region: null, confidence: 0.35 };
  if (/[㐀-鿿]/.test(text)) return { language: 'zh', countryCode: null, region: 'East Asia', confidence: 0.4 };
  if (detectVietnameseScript(text)) {
    return { language: 'vi', countryCode: null, region: 'Southeast Asia', confidence: 0.4 };
  }

  if (MALAY_WORDS.test(text)) return { language: 'ms', countryCode: null, region: 'Southeast Asia', confidence: 0.35 };
  if (INDONESIAN_WORDS.test(text)) return { language: 'id', countryCode: null, region: 'Southeast Asia', confidence: 0.35 };
  if (FILIPINO_WORDS.test(text)) return { language: 'fil', countryCode: null, region: 'Southeast Asia', confidence: 0.35 };
  if (SWAHILI_WORDS.test(text)) return { language: 'sw', countryCode: null, region: 'East Africa', confidence: 0.3 };
  if (FRENCH_WORDS.test(text)) return { language: 'fr', countryCode: null, region: null, confidence: 0.3 };
  if (ENGLISH_WORDS.test(text)) return { language: 'en', countryCode: null, region: null, confidence: 0.25 };
  return null;
}

/* ------------------------------------------------------------------ */
/* 综合判定                                                             */
/* ------------------------------------------------------------------ */

const SOURCE_RANK = Object.freeze({
  profile_location: 0,
  page_address: 1,
  phone_prefix: 2,
  city_mention: 3,
  currency: 4,
  language: 5,
  group: 6,
});

/* ------------------------------------------------------------------ */
/* 产地/规格词 vs 车辆所在地                                             */
/* ------------------------------------------------------------------ */
// 二手车帖里的 "Belgium standard"、"Direct Japan"、"Canada spec" 说的是
// 车辆的生产/进口来源和规格，不是车现在所在的国家。尼日利亚市场尤其常见
// "Belgium standard"（欧规二手车）。若不剔除，一辆停在 Port Harcourt 的
// 车会被统计成比利时。这里只剔除「紧邻」产地标记的国家名，独立出现的
// 国家名（"Location: Nigeria"）不受影响。

const ORIGIN_SUFFIX = /^\s*(?:standard|grade|spec|specs|specification|version|assembly|assembled|import|imported|direct|baby)\b/;
const ORIGIN_PREFIX = /\b(?:direct|directly|import|imports|imported|from|made in|shipped from|assembled in|assembly in|foreign)\s*$/;

/** 把产地/规格语境里的国家名替换为空格，保留其余文本与位置。 */
export function maskVehicleOriginMentions(rawText) {
  let text = normalizeForMatch(rawText);
  if (text === '') return text;
  for (const alias of Object.keys(COUNTRY_ALIASES)) {
    if (/[㐀-鿿]/.test(alias)) continue;
    let index = findTerm(text, alias);
    while (index !== -1) {
      const end = index + alias.length;
      const after = text.slice(end, end + 24);
      const before = text.slice(Math.max(0, index - 30), index);
      // 尼日利亚车源里的 “Belgium” 基本是欧规车况的同义词
      // （Belgium engine / just like Belgium / Bring your Belgium），
      // 只有明确的地点话术（in Belgium / from Belgium / location Belgium）才算所在地。
      const belgiumGrade = /^belgi/.test(alias) && !/\b(?:in|from|located|location|based)\s*$/i.test(before);
      if (belgiumGrade || ORIGIN_SUFFIX.test(after) || ORIGIN_PREFIX.test(before)) {
        text = text.slice(0, index) + ' '.repeat(alias.length) + text.slice(end);
      }
      const next = findTerm(text.slice(end), alias);
      index = next === -1 ? -1 : end + next;
    }
  }
  return text.replace(/\s+/g, ' ').trim();
}

function slugText(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (!/facebook\.com$/i.test(url.hostname)) return '';
    const id = url.searchParams.get('id');
    const path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, '');
    return [path.replace(/[/._-]+/g, ' '), id ? ` ${id}` : ''].join(' ');
  } catch {
    return '';
  }
}

function emptyCountry() {
  return {
    countryCode: null,
    countryName: null,
    region: null,
    city: null,
    countrySource: 'unknown',
    countryConfidence: 0,
  };
}

/**
 * 综合国家判定。
 *
 * 输入（全部可选）：
 *   profileUrl / pageUrl   Facebook 主页/公共主页地址（vanity slug 里的地名算 page_address）
 *   nameText               姓名（只用于越南语文字判定，不当作地名）
 *   phoneText              主页上单独抽出的电话（tel: 链接等），按电话区号判定
 *   bioText                简介/类别/主页头部的合并文本
 *   postsText              近期帖子正文数组
 *   groupText              群组名/群组介绍
 *
 * 输出：
 *   { countryCode, countryName, region, city, countrySource, countryConfidence }
 *
 * 判定顺序（§4）：主页地址 > Page 地址/电话区号 > 帖子城市 > 币种 > 语言/群组；
 * 冲突取置信度最高者，同分按上述顺序。无信号时 countryCode=null / source=unknown。
 *
 * 受控例外（都有字段/格式约束，不是放宽猜测）：
 *   - 主页简介里的尼日利亚本地手机号可无「call/WhatsApp」标签，但必须是独立的
 *     11 位 070/071/080/081/090/091 号码（source=phone_prefix，0.72）；
 *   - 越南本地手机号 09xxxxxxxx（0 + 9 位）可在简介/电话字段无标签出现
 *     （source=phone_prefix，0.72）；03/07/08 号段需有电话标签，05x 因与加纳重叠不收；
 *   - 越南语专用文字：姓名强信号 0.92 / 弱信号 0.86，简介 0.62/0.58，帖子强信号 0.6，
 *     source=language；姓名置信度高于主页地址(0.85)与简介城市(0.9)，避免被噪声地名压过；
 *     普通拉丁姓名不会命中；界面文案行（Bộ sưu tập 等）先剔除再判定。
 */
export function inferCountry({
  profileUrl = '',
  pageUrl = '',
  nameText = '',
  phoneText = '',
  bioText = '',
  postsText = [],
  groupText = '',
  // 车辆所在地判定用：电话是卖家的联系方式（常见跨境 WhatsApp 号），
  // 不能代表车停在哪里。车辆场景传 true，忽略所有电话区号候选。
  ignorePhone = false,
} = {}) {
  const candidates = [];
  const add = (countryCode, city, countrySource, countryConfidence, regionOnly = null) => {
    if (!countryCode && !regionOnly) return;
    candidates.push({ countryCode, city, countrySource, countryConfidence, regionOnly });
  };

  const readLocation = (text, source, cityConfidence, countryConfidence, loose = false) => {
    const location = detectLocation(text)
      ?? (loose ? detectLocationLoose(text) : null);
    if (!location) return;
    const city = location.kind === 'city' ? location.city : null;
    add(location.countryCode, city, source, city ? cityConfidence : countryConfidence);
  };

  // 1) 主页 / Page 地址里的地名。
  for (const [url, source] of [[profileUrl, 'page_address'], [pageUrl, 'page_address']]) {
    if (!url) continue;
    readLocation(slugText(url), source, 0.85, 0.85, true);
  }

  // 1.5) 姓名：只认越南语文字，不把姓名里的地名当 location（避免重名/品牌名误判）。
  // 姓名是最强的个人属性，置信度要高于主页地址(0.85)和简介城市(0.9)，
  // 否则中文/越南语界面文案里的短城市别名（Bộ → Bo/SL）会压过它。
  if (nameText) {
    const vietnamese = detectVietnameseScript(nameText);
    if (vietnamese) {
      add(vietnamese.countryCode, null, 'language', vietnamese.strength >= 2 ? 0.92 : 0.86);
    }
  }

  // 1.6) 主页结构化的 tel: 电话（资料页常见 0813… 单独成项，未必进 headline）。
  if (phoneText && !ignorePhone) {
    const phone = detectPhoneCountry(phoneText, { allowUnlabeledLocal: true });
    if (phone) add(phone.countryCode, null, 'phone_prefix', phone.confidence);
  }

  // 2) 简介 / 类别文本（profile_location）。
  if (bioText) {
    // 主页头部由多个 dir=auto 行拼接，逐段判定，避免界面文案里的短词变成城市。
    const segments = splitProfileSegments(bioText);
    for (const segment of segments) {
      if (!isLocationSegment(segment)) continue;
      readLocation(segment, 'profile_location', 0.9, 0.88);
    }
    // 主页简介允许尼日利亚/越南本地手机号无标签出现（资料页常见只有一行号码）。
    if (!ignorePhone) {
      const phone = detectPhoneCountry(bioText, { allowUnlabeledLocal: true });
      if (phone) add(phone.countryCode, null, 'phone_prefix', phone.confidence);
    }
    const currency = detectCurrency(bioText);
    const currencyInfo = currency ? CURRENCY_COUNTRY[currency.currency] : null;
    if (currencyInfo && (currencyInfo.countryCode || currencyInfo.region)) {
      add(currencyInfo.countryCode, null, 'currency', currencyInfo.confidence, currencyInfo.region);
    }
    const language = detectLanguage(bioText);
    if (language && (language.countryCode || language.region)) {
      add(language.countryCode, null, 'language', language.confidence, language.region);
    }
    // 先剔除纯界面文案行，避免越南语本地化的 FB 界面把任何资料都判成 VN。
    const scriptText = segments.filter((segment) => !isUiLabelSegment(segment)).join(' ');
    const vietnamese = detectVietnameseScript(scriptText);
    if (vietnamese) {
      add('VN', null, 'language', vietnamese.strength >= 2 ? 0.62 : 0.58);
    }
  }

  // 3) 帖子文本：城市名、电话、币种、语言。
  const posts = Array.isArray(postsText) ? postsText.filter((item) => typeof item === 'string' && item.trim()) : [];
  for (const text of posts) {
    readLocation(text, 'city_mention', 0.72, 0.7);
    if (!ignorePhone) {
      const phone = detectPhoneCountry(text);
      if (phone) add(phone.countryCode, null, 'phone_prefix', Math.min(phone.confidence, 0.75));
    }
    const currency = detectCurrency(text);
    const currencyInfo = currency ? CURRENCY_COUNTRY[currency.currency] : null;
    if (currencyInfo && (currencyInfo.countryCode || currencyInfo.region)) {
      add(currencyInfo.countryCode, null, 'currency', Math.min(currencyInfo.confidence, 0.55), currencyInfo.region);
    }
    const language = detectLanguage(text);
    if (language && (language.countryCode || language.region)) {
      add(language.countryCode, null, 'language', Math.min(language.confidence, 0.32), language.region);
    }
    // 帖子里的越南语文字只有强信号（ă/đ/ơ/ư 或 ≥2 个声调元音）才升级到 VN；
    // 单字声调仍按 detectLanguage 的弱 region 处理，避免跨境贴文误判。
    const vietnamese = detectVietnameseScript(text);
    if (vietnamese && vietnamese.strength >= 2) {
      add('VN', null, 'language', 0.6);
    }
  }

  // 4) 群组上下文（最弱）。
  if (groupText) {
    readLocation(groupText, 'group', 0.5, 0.5);
    const currency = detectCurrency(groupText);
    const currencyInfo = currency ? CURRENCY_COUNTRY[currency.currency] : null;
    if (currencyInfo && (currencyInfo.countryCode || currencyInfo.region)) {
      add(currencyInfo.countryCode, null, 'currency', Math.min(currencyInfo.confidence, 0.45), currencyInfo.region);
    }
  }

  if (candidates.length === 0) return emptyCountry();

  candidates.sort((a, b) => (
    b.countryConfidence - a.countryConfidence
    || (SOURCE_RANK[a.countrySource] ?? 99) - (SOURCE_RANK[b.countrySource] ?? 99)
  ));
  const best = candidates[0];

  if (!best.countryCode) {
    return {
      countryCode: null,
      countryName: null,
      region: best.regionOnly ?? null,
      city: null,
      countrySource: best.countrySource,
      countryConfidence: round4(best.countryConfidence),
    };
  }

  // 最高分候选可能只是电话/姓名（没有 city）；若同国还有城市候选，把城市补上。
  const city = best.city
    ?? candidates.find((candidate) => candidate.countryCode === best.countryCode && candidate.city)?.city
    ?? null;

  const info = COUNTRY_TABLE[best.countryCode];
  return {
    countryCode: best.countryCode,
    countryName: info?.name ?? null,
    region: info?.region ?? best.regionOnly ?? null,
    city,
    countrySource: best.countrySource,
    countryConfidence: round4(best.countryConfidence),
  };
}

function round4(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(Math.min(1, Math.max(0, number)) * 10000) / 10000;
}

/**
 * 是否命中 regions/countries 过滤。两边都为空时一律通过；
 * 指定过滤时，国家未知视为不命中（不猜）。
 */
export function matchesCountryFilters(
  country,
  { regions = [], countries = [] } = {},
) {
  const list = country && typeof country === 'object' ? country : {};
  const wantedRegions = (Array.isArray(regions) ? regions : [])
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean);
  const wantedCountries = (Array.isArray(countries) ? countries : [])
    .map((value) => String(value ?? '').trim().toUpperCase())
    .filter(Boolean);

  if (wantedCountries.length > 0) {
    const code = typeof list.countryCode === 'string' ? list.countryCode.toUpperCase() : '';
    if (!code || !wantedCountries.includes(code)) return false;
  }
  if (wantedRegions.length > 0) {
    const region = typeof list.region === 'string' ? list.region.trim().toLowerCase() : '';
    if (!region || !wantedRegions.includes(region)) return false;
  }
  return true;
}

