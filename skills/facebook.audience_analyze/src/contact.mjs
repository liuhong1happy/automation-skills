// 纯函数：从「已经抓到的」主页简介 / 帖子正文 / 页面链接中提取可选的人
// 级字段：language 与 contact（phone / whatsapp / email）。
//
// 约束（R-06）：
//   - 不发起任何网络请求、不额外打开页面；输入只有 analyzeProfile 已有的
//     headline、posts[].text 与 header/post 的 hrefs。
//   - 只输出字面存在的信息；找不到就省略字段，绝不猜测。
//   - 电话/WhatsApp 归一为 E.164-ish `+<digits>`，且必须有明确国家码
//     （`+` / `00` 前缀、wa.me 链接、api.whatsapp.com?phone=）。
//   - 年份 / VIN / Facebook uid 这类裸数字串不会被当成电话。
//
// 本文件不 import 浏览器、网络或 sidecar 模块，`node --test` 直接覆盖。

import { detectPhoneCountry, detectVietnameseScript } from './country.mjs';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// wa.me/<number>：WhatsApp 短链只接受 7–15 位数字。
const WA_LINK_RE = /wa\.me\/(\+?\d{7,15})/gi;
// api.whatsapp.com/send?phone=<number>（也接受 whatsapp.com/send）。
const WA_API_RE = /whatsapp\.com\/send\/?\?[^\s"'<>]*\bphone=([+%\d\s().-]{7,30})/gi;
// 正文里的 "WhatsApp +234 ..."（必须有 + 或 00，避免把裸数字串当号码）。
const WA_TEXT_RE = /\bwhats\s*app\b[^\d+]{0,15}((?:\+|00)\s*\d[\d\s().-]{6,18}\d)/gi;
// 明确国际号码：+ 或 00 开头。年份/VIN/uid 没有这个前缀，不会命中。
const INTL_PHONE_RE = /(?:\+|00)\s*\d[\d\s().-]{6,18}\d/g;
const TEL_HREF_RE = /^tel:\/*\s*(.+)$/i;

function digitsOf(value) {
  return String(value ?? '').replace(/\D/g, '');
}

/** 去掉 URL 编码（api.whatsapp.com 的 phone 参数常写成 %2B234…）。 */
function safeDecode(value) {
  try {
    return decodeURIComponent(String(value ?? ''));
  } catch {
    return String(value ?? '');
  }
}

/**
 * 归一一个「已经是国际号码」的候选串，返回 `+<digits>` 或 null。
 * detectPhoneCountry 会校验国家码并处理 `00` 前缀；我们额外限制 7–15 位，
 * 避免把两段相邻数字拼成一个超长号码。
 */
function normalizeInternational(raw) {
  let text = String(raw ?? '').replace(/[^\d+]/g, '');
  if (text.startsWith('00')) text = `+${text.slice(2)}`;
  if (!text.startsWith('+')) return null;
  const digits = text.slice(1);
  if (!/^\d{7,15}$/.test(digits)) return null;
  return detectPhoneCountry(text)?.phone ?? null;
}

function normalizeWhatsAppLink(raw) {
  const digits = digitsOf(raw);
  if (!/^\d{7,15}$/.test(digits)) return null;
  // wa.me 里的号码就是国际格式；用 detectPhoneCountry 的国家码表校验。
  return detectPhoneCountry(`wa.me/${digits}`)?.phone ?? null;
}

function normalizeWhatsAppApi(raw) {
  const decoded = safeDecode(raw).trim();
  const digits = digitsOf(decoded);
  if (!/^\d{7,15}$/.test(digits)) return null;
  return detectPhoneCountry(`+${digits}`)?.phone ?? null;
}

function normalizeEmail(raw) {
  const value = String(raw ?? '').trim().toLowerCase().replace(/[.,;:)]+$/, '');
  return value || null;
}

/**
 * 从已抓取的文本与链接里抽联系方式。
 * @param {{ texts?: string[], hrefs?: string[] }} input
 * @returns {{phone?: string, whatsapp?: string, email?: string} | null}
 */
export function extractContact({ texts = [], hrefs = [] } = {}) {
  let email = null;
  let whatsapp = null;
  let phone = null;

  const textList = (Array.isArray(texts) ? texts : []).map((value) => String(value ?? ''));

  // 1) 正文里的 WhatsApp 链接与 "WhatsApp +…"。
  const waRangesByText = [];
  for (const text of textList) {
    const ranges = [];
    for (const match of text.matchAll(WA_LINK_RE)) {
      const value = normalizeWhatsAppLink(match[1]);
      whatsapp ??= value;
      ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
    for (const match of text.matchAll(WA_API_RE)) {
      const value = normalizeWhatsAppApi(match[1]);
      whatsapp ??= value;
      ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
    for (const match of text.matchAll(WA_TEXT_RE)) {
      const value = normalizeInternational(match[1]);
      whatsapp ??= value;
      ranges.push([match.index ?? 0, (match.index ?? 0) + match[0].length]);
    }
    waRangesByText.push(ranges);
  }

  // 2) 正文里的邮箱与明确国际号码。被 WhatsApp 片段覆盖的号码不重复算作
  //    phone（它已经在 whatsapp 字段里）。
  for (let i = 0; i < textList.length; i += 1) {
    const text = textList[i];
    for (const match of text.matchAll(EMAIL_RE)) {
      email ??= normalizeEmail(match[0]);
    }
    const waRanges = waRangesByText[i];
    for (const match of text.matchAll(INTL_PHONE_RE)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (waRanges.some(([from, to]) => start >= from && start < to)) continue;
      phone ??= normalizeInternational(match[0]);
    }
  }

  // 3) 链接：wa.me / api.whatsapp.com / tel:。链接是明确的结构化信号，
  //    作为正文缺失时的补充；同一号码由 `??=` 自动去重（只保留首个）。
  for (const raw of Array.isArray(hrefs) ? hrefs : []) {
    const href = safeDecode(raw).trim();
    if (!href) continue;

    for (const match of href.matchAll(WA_LINK_RE)) {
      whatsapp ??= normalizeWhatsAppLink(match[1]);
    }
    for (const match of href.matchAll(WA_API_RE)) {
      whatsapp ??= normalizeWhatsAppApi(match[1]);
    }
    const tel = TEL_HREF_RE.exec(href);
    if (tel) phone ??= normalizeInternational(tel[1]);
  }

  if (!phone && !whatsapp && !email) return null;
  const contact = {};
  if (phone) contact.phone = phone;
  if (whatsapp) contact.whatsapp = whatsapp;
  if (email) contact.email = email;
  return contact;
}

/* ------------------------------------------------------------------ */
/* 语言                                                                */
/* ------------------------------------------------------------------ */

// 文字系统规则：这些脚本/字符基本只对应一个语言（或一个语族），命中即可
// 给出小写短码；日文先于中文判断，因为日文正文同时包含汉字。
const SCRIPT_RULES = [
  { code: 'ja', re: /[぀-ヿ]/g, min: 1 },
  { code: 'ko', re: /[가-힯]/g, min: 2 },
  { code: 'zh', re: /[一-鿿]/g, min: 2 },
  { code: 'ru', re: /[Ѐ-ӿ]/g, min: 3 },
  { code: 'ar', re: /[؀-ۿ]/g, min: 3 },
  { code: 'th', re: /[฀-๿]/g, min: 2 },
  { code: 'am', re: /[ሀ-፿]/g, min: 2 },
];

// 拉丁字母语言只能靠区分度较高的词表。要求至少 2 个不同的词命中，
// 单个 "car"/"for" 之类的偶然词不足以判定语言。
const WORD_MARKERS = [
  ['fr', ['voiture', 'vendre', 'prix', 'avec', 'pour', 'neuf', 'occasion', 'bonjour', 'merci', 'disponible', 'automobile']],
  ['sw', ['gari', 'magari', 'bei', 'nauza', 'tafadhali', 'inauzwa', 'gani']],
  ['id', ['mobil', 'kendaraan', 'dengan', 'yang', 'tersedia', 'murah', 'biaya', 'bekas']],
  ['ms', ['kereta', 'kenderaan', 'boleh', 'hubungi', 'tempah', 'terpakai']],
  ['fil', ['kotse', 'bibili', 'magkano', 'presyo', 'sasakyan', 'segunda mano']],
  ['en', [
    'the', 'and', 'for', 'with', 'this', 'that', 'from', 'car', 'cars',
    'dealer', 'dealers', 'showroom', 'import', 'imports', 'export', 'exporter',
    'vehicle', 'vehicles', 'motor', 'motors', 'sale', 'sales', 'price',
    'prices', 'available', 'selling', 'buy', 'sell', 'used', 'new', 'contact',
    'call', 'whatsapp', 'delivery', 'finance',
  ]],
];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countMarkers(text, markers) {
  let hits = 0;
  for (const marker of markers) {
    if (new RegExp(`\\b${escapeRegExp(marker)}\\b`, 'i').test(text)) hits += 1;
  }
  return hits;
}

/**
 * 从已抓取的文本判断语言。返回小写短码（en/fr/zh/ru/ar/th/am/vi/ja/ko/…）
 * 或 null。判不出时返回 null，不猜。
 * @param {string[]} texts
 */
export function inferLanguage(texts = []) {
  const text = (Array.isArray(texts) ? texts : [])
    .map((value) => String(value ?? ''))
    .filter(Boolean)
    .join('\n');
  if (text.trim() === '') return null;

  for (const rule of SCRIPT_RULES) {
    const matches = text.match(rule.re);
    if (matches && matches.length >= rule.min) return rule.code;
  }

  // 越南语：只认强信号（ă/đ/ơ/ư，或 ≥2 个不同的越南语声调元音），
  // 单个带声调元音不足以判定。
  if (detectVietnameseScript(text)?.strength >= 2) return 'vi';

  let best = null;
  let bestHits = 0;
  for (const [code, markers] of WORD_MARKERS) {
    const hits = countMarkers(text, markers);
    if (hits >= 2 && hits > bestHits) {
      best = code;
      bestHits = hits;
    }
  }
  return best;
}
