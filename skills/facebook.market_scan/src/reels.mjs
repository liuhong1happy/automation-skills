// facebook.market_scan 的 Reels 采集面纯函数：
//   - isReelUrl / normalizeReelUrl   单条 reel 地址识别与归一（/reel/<id>、/reels/<id>）
//   - normalizeReelsUrl              Reels 信息流入口（/reels/）或单条 reel
//   - pickReelAuthorHref             从一组链接里挑可解析的个人主页（复用 params 的 parseProfileLink）
//   - reelSkipReason                 打开前/读取后判定该条 reel 的跳过原因
//
// 这里不 import 浏览器或网络模块；`node --test` 直接覆盖。
// 注意：params.mjs 会 import 本文件的 URL 归一函数，本文件又 import params 的
// parseProfileLink。两者都是函数声明（提升），运行期才调用，循环依赖安全。

import { parseProfileLink } from './params.mjs';

const BASE_URL = 'https://www.facebook.com/';
const FACEBOOK_HOST = /^(?:[a-z0-9-]+\.)?facebook\.com$/i;
// Reel id 是纯数字；/reel/following、/reel/profile 是导航链接，不能当单条 reel。
const REEL_PATH = /^\/(?:reels?)\/(\d+)\/?$/i;

/** 解析成 URL 并校验 facebook.com https；失败返回 null。 */
function facebookUrl(value, baseUrl = BASE_URL) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try {
    url = new URL(value.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!FACEBOOK_HOST.test(url.hostname.toLowerCase())) return null;
  return url;
}

/** 是否单条 reel 地址（/reel/<id> 或 /reels/<id>）；/watch/?v= 不算。 */
export function isReelUrl(value, baseUrl = BASE_URL) {
  const url = facebookUrl(value, baseUrl);
  return Boolean(url && REEL_PATH.test(url.pathname));
}

/**
 * 把单条 reel 地址归一成 https://www.facebook.com/reel/<id>/。
 * 支持 /reel/<id>、/reels/<id>（含 m.facebook.com）；/watch/?v=、主页/群组链接返回 null。
 */
export function normalizeReelUrl(value, baseUrl = BASE_URL) {
  const url = facebookUrl(value, baseUrl);
  if (!url) return null;
  const match = url.pathname.match(REEL_PATH);
  if (!match) return null;
  return `https://www.facebook.com/reel/${match[1]}/`;
}

/**
 * Reels 入口：/reels/（信息流）归一到 /reels/，单条 reel 归一到 /reel/<id>/。
 * 其它 facebook https 地址（/watch、主页、群组）返回 null。
 */
export function normalizeReelsUrl(value, baseUrl = BASE_URL) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const url = facebookUrl(value, baseUrl);
  if (!url) return null;
  if (/^\/reels\/?$/i.test(url.pathname)) return 'https://www.facebook.com/reels/';
  return normalizeReelUrl(value, baseUrl);
}

/**
 * 从一组链接里挑第一条可解析的个人主页，返回规范 profileUrl；群组/Page 链接不算。
 * parseProfileLink 已支持 /groups/<gid>/user/<uid>/ 这类群组作者链接。
 */
export function pickReelAuthorHref(hrefs) {
  for (const href of Array.isArray(hrefs) ? hrefs : []) {
    const parsed = parseProfileLink(href);
    if (parsed?.profileUrl) return parsed.profileUrl;
  }
  return null;
}

/**
 * 该条 reel 是否值得分析；返回跳过原因或 null（可继续）。
 * - no_permalink：地址无法归一成 reel
 * - author_unavailable：抽不到个人主页作者（群组/Page 链接不算）
 * - empty_caption：正文为空，无法做术语判定
 */
export function reelSkipReason({ permalink = null, authorHref = null, text = null } = {}) {
  if (!normalizeReelUrl(permalink)) return 'no_permalink';
  if (!pickReelAuthorHref([authorHref])) return 'author_unavailable';
  if (!String(text ?? '').trim()) return 'empty_caption';
  return null;
}
