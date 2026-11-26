// 本地黑名单缓存：即使服务端注入缺失或跨版本升级，终端也会记住已经确认
// “没有买卖车价值”的群组 / 主页 / 个人，下次运行直接跳过。
//
// 文件放在 accountRef 的持久 Chrome profile 目录里（按账号隔离）：
//   <profileDir>/.ops-<skillId>.blacklist.json
// 内容只存入口 URL 与轻量元数据，不含帖子正文、姓名之外的个人信息。

import fs from 'node:fs';
import path from 'node:path';

export const LOCAL_CACHE_VERSION = 1;
export const LOCAL_CACHE_LIMIT = 2000;

function cacheFile(profileDir, skillId) {
  if (typeof profileDir !== 'string' || !path.isAbsolute(profileDir)) return null;
  return path.join(profileDir, `.ops-${skillId}.blacklist.json`);
}

/** 读取缓存；任何损坏/权限问题都当作空缓存，不影响采集。 */
export function loadBlacklistCache(profileDir, skillId) {
  const file = cacheFile(profileDir, skillId);
  if (!file) return new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.version !== LOCAL_CACHE_VERSION || typeof raw.entries !== 'object') {
      return new Map();
    }
    const map = new Map();
    for (const [url, entry] of Object.entries(raw.entries)) {
      if (typeof url !== 'string' || !entry || typeof entry !== 'object') continue;
      map.set(url, {
        type: typeof entry.type === 'string' ? entry.type : 'profile',
        name: typeof entry.name === 'string' ? entry.name : null,
        count: Number.isFinite(Number(entry.count)) ? Number(entry.count) : 0,
        reason: typeof entry.reason === 'string' ? entry.reason : 'irrelevant',
        at: typeof entry.at === 'string' ? entry.at : new Date().toISOString(),
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

function canonical(url, type) {
  if (typeof url !== 'string') return null;
  const text = url.trim();
  if (!/^https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\//i.test(text)) return null;
  if (type === 'group') {
    const match = text.match(/\/groups\/([^/?#]+)/i);
    return match ? `https://www.facebook.com/groups/${match[1]}` : text;
  }
  const id = text.match(/[?&]id=(\d{3,})/);
  if (id) return `https://www.facebook.com/profile.php?id=${id[1]}`;
  try {
    const segments = new URL(text).pathname.split('/').filter(Boolean);
    return segments.length === 1 ? `https://www.facebook.com/${segments[0]}` : text;
  } catch {
    return null;
  }
}

/**
 * 合并本次报告的黑名单候选并落盘。旧的条目保留（除非超过上限），
 * 新条目覆盖同 URL 的元数据。
 *
 * @param {string} profileDir
 * @param {string} skillId
 * @param {Array<{entryType?:string,entryUrl?:string,entryName?:string,count?:number,reason?:string}>} entries
 */
export function mergeBlacklistCache(profileDir, skillId, entries) {
  const file = cacheFile(profileDir, skillId);
  if (!file) return;
  const map = loadBlacklistCache(profileDir, skillId);
  const now = new Date().toISOString();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const type = entry?.entryType === 'group' ? 'group' : 'profile';
    const url = canonical(entry?.entryUrl, type);
    if (!url) continue;
    map.set(url, {
      type,
      name: typeof entry.entryName === 'string' && entry.entryName.trim()
        ? entry.entryName.trim().slice(0, 120)
        : (map.get(url)?.name ?? null),
      count: Number.isFinite(Number(entry?.count)) ? Number(entry.count) : (map.get(url)?.count ?? 0),
      reason: typeof entry?.reason === 'string' ? entry.reason : 'irrelevant',
      at: now,
    });
  }
  if (map.size === 0) return;
  // 超限时按时间保留最新的条目，避免缓存无限增长。
  let kept = [...map.entries()];
  if (kept.length > LOCAL_CACHE_LIMIT) {
    kept.sort((a, b) => String(b[1].at).localeCompare(String(a[1].at)));
    kept = kept.slice(0, LOCAL_CACHE_LIMIT);
  }
  const payload = {
    version: LOCAL_CACHE_VERSION,
    updatedAt: now,
    entries: Object.fromEntries(kept),
  };
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // 缓存写失败不影响采集结果；服务端黑名单仍是事实源。
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}
