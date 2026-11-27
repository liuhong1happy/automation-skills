// 站点登录凭据与自动登录。
//
// 凭据只从本机文件读取，不进任务参数、不进数据库、不打印：
//   1. $OPS_SITE_CREDENTIALS（显式指定的 JSON 文件）
//   2. $OPS_HOME/secrets/sites.json（默认 ~/.ops/secrets/sites.json）
// 文件格式：{ "<site>": { "username": "...", "password": "..." } }
//
// 登录只在确认「当前是登录表单」时执行一次；失败不重试、不猜测，交给
// account_not_logged_in / need_human 让人处理。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function credentialsPaths({ env = process.env, home = os.homedir() } = {}) {
  const opsHome = (env.OPS_HOME && env.OPS_HOME.trim()) || path.join(home, '.ops');
  return [
    env.OPS_SITE_CREDENTIALS,
    path.join(opsHome, 'secrets', 'sites.json'),
    path.join(home, '.ops', 'secrets', 'sites.json'),
  ].filter(Boolean);
}

/** 读取某个站点的用户名/密码；不存在或不可读时返回 null。 */
export function loadSiteCredentials(siteKey, options = {}) {
  for (const file of credentialsPaths(options)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const entry = parsed?.[siteKey];
    if (entry && typeof entry.username === 'string' && typeof entry.password === 'string'
      && entry.username.trim() !== '' && entry.password !== '') {
      return { username: entry.username, password: entry.password };
    }
  }
  return null;
}
