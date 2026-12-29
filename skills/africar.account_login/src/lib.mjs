// africar.account_login 的纯函数与本地凭据读取。
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSiteConfig, SITE_IDS } from './sites.mjs';
import { InputError, invalid } from './errors.mjs';

export { InputError };

export const SKILL_ID = 'africar.account_login';
export const DEFAULT_VERIFY_SECONDS = 180;
export const VERIFY_SECONDS_MIN = 0;
export const VERIFY_SECONDS_MAX = 600;
export const DEFAULT_TIMEOUT_MS = 600000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 1800000;

const PROFILE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EXISTING_AFRICAR_ORDER = ['carisowo', 'cargambia', 'carliberia', 'angolacar', 'carmunu'];

function asInteger(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function optionalText(value, field, maxLen) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > maxLen) throw invalid(`${field} is too long (max ${maxLen})`);
  return trimmed;
}

function asBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
}

/**
 * 解析并校验 skill 参数。
 * 密码优先使用任务参数 password，未传时从终端本机 ~/.ops/secrets/sites.json 读取。
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : Object.assign({}, raw);

  const actionRaw = typeof input.action === 'string' ? input.action.trim().toLowerCase() : 'check';
  if (!['check', 'login'].includes(actionRaw)) {
    throw invalid('action must be check or login');
  }
  const action = actionRaw;

  let site = 'all';
  let config = null;
  if (input.site !== undefined && input.site !== null && String(input.site).trim() !== '') {
    const requested = String(input.site).trim().toLowerCase();
    if (requested === 'all' || requested === '*') {
      site = 'all';
    } else {
      config = getSiteConfig(requested);
      if (!config) throw invalid(`site must be one of: all, ${SITE_IDS.join(', ')}`);
      site = config.key;
    }
  }

  const email = optionalText(input.email, 'email', 160);
  if (email && !EMAIL_RE.test(email)) throw invalid(`email is not a valid address: ${email}`);

  // 可选密码；不 trim，密码里的空格可能有意义。
  let password = null;
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (typeof input.password !== 'string') throw invalid('password must be a string');
    if (input.password.length > 256) throw invalid('password is too long (max 256)');
    password = input.password;
  }

  const accountRef = optionalText(input.accountRef, 'accountRef', 128);
  if (accountRef && !PROFILE_RE.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }
  if (accountRef && site === 'all') {
    throw invalid('accountRef is only allowed when site is a single site');
  }

  const verifySeconds = clamp(
    asInteger(input.verifySeconds, DEFAULT_VERIFY_SECONDS),
    VERIFY_SECONDS_MIN,
    VERIFY_SECONDS_MAX,
  );
  const timeoutMs = clamp(
    asInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS),
    TIMEOUT_MIN_MS,
    TIMEOUT_MAX_MS,
  );

  return {
    action,
    site,
    sites: site === 'all' ? [...SITE_IDS] : [site],
    config,
    email,
    password,
    accountRef,
    headless: asBoolean(input.headless, false),
    autoLogin: asBoolean(input.autoLogin, true),
    verifySeconds,
    timeoutMs,
  };
}

// ---------------------------------------------------------------------------
// 本机凭据（~/.ops/secrets/sites.json）
// ---------------------------------------------------------------------------

export function credentialFilePaths({ env = process.env, home = os.homedir() } = {}) {
  const opsHome = (env.OPS_HOME && env.OPS_HOME.trim()) || path.join(home, '.ops');
  const files = [
    env.OPS_SITE_CREDENTIALS,
    path.join(opsHome, 'secrets', 'sites.json'),
    path.join(home, '.ops', 'secrets', 'sites.json'),
  ].filter(Boolean);
  return [...new Set(files)];
}

function validCredential(entry) {
  return Boolean(
    entry
    && typeof entry === 'object'
    && typeof entry.username === 'string'
    && entry.username.trim() !== ''
    && typeof entry.password === 'string'
    && entry.password !== '',
  );
}

/**
 * 找站点登录口令，绝不回传/打印密码。
 * 优先级：
 *   1. sites.json[<site>]
 *   2. sites.json[registration]
 *   3. 任一 AfriCar 国家站且 username 与 email 相同的条目
 */
export function loadStoredCredentials({ site, email, env, home } = {}) {
  for (const file of credentialFilePaths({ env, home })) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

    const own = parsed[site];
    if (validCredential(own)) {
      return {
        username: own.username.trim(),
        password: own.password,
        source: `${path.basename(file)}[${site}]`,
      };
    }

    const registration = parsed.registration;
    if (validCredential(registration)) {
      return {
        username: registration.username.trim(),
        password: registration.password,
        source: `${path.basename(file)}[registration]`,
      };
    }

    const wantedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const candidates = [
      ...EXISTING_AFRICAR_ORDER,
      ...SITE_IDS.filter((id) => !EXISTING_AFRICAR_ORDER.includes(id)),
    ];
    for (const key of candidates) {
      const entry = parsed[key];
      if (!validCredential(entry)) continue;
      if (wantedEmail && entry.username.trim().toLowerCase() !== wantedEmail) continue;
      return {
        username: entry.username.trim(),
        password: entry.password,
        source: `${path.basename(file)}[${key}]`,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 页面状态判定
// ---------------------------------------------------------------------------

export const LOGGED_IN_LINK_RE = /(?:sign[_-]?out|logout|log[_-]?out|déconnexion|deconnexion|se déconnecter|sair|terminar sessão|退出|登出)/i;
export const LOGGED_IN_TEXT_RE = /(?:déconnexion|deconnexion|se déconnecter|sign out|log out|logout|退出登录|登出)/i;
export const LOGIN_FAILED_RE = /(?:login ou mot de passe incorrect|mot de passe (?:est )?incorrect|identifiants (?:invalides|incorrects)|invalid (?:email|login) or password|invalid credentials|wrong password|e-?mail ou mot de passe incorrect|usuário ou senha inválidos|credenciais inválidas)/i;
export const RATE_LIMITED_RE = /(?:too many requests|rate limit|trop de demandes|trop de tentatives|demasiados pedidos|muitos pedidos)/i;
export const CAPTCHA_RE = /(?:captcha|turnstile|vérifiez que vous n['’]êtes pas un robot|verify you are human|正在进行安全验证|just a moment|checking your browser|请稍候…|attention required|security verification|human verification)/i;

export const CHALLENGE_MARKER_SELECTOR = '#challenge-form, #challenge-running, #challenge-stage, .cf-browser-verification, #cf-please-wait, #cf-chl-widget-aflvg_response, iframe[src*="challenges.cloudflare.com"]';

/**
 * 判定当前页面状态。
 *
 * @param {{url?: string, bodyText?: string, signOutLink?: boolean, hasLoginForm?: boolean, hasPasswordField?: boolean, challenge?: boolean, errorText?: string}} state
 * @returns {{kind: 'logged_in'|'logged_out'|'need_human'|'rate_limited'|'login_failed', message: string}}
 */
export function classifyAuthOutcome(state) {
  const text = typeof state?.bodyText === 'string' ? state.bodyText : '';
  const errorText = typeof state?.errorText === 'string' ? state.errorText : '';
  const hasPasswordField = Boolean(state?.hasPasswordField);
  const hasLoginForm = Boolean(state?.hasLoginForm);

  if (state?.challenge || CAPTCHA_RE.test(text) || CAPTCHA_RE.test(errorText)) {
    return { kind: 'need_human', message: 'verification challenge present' };
  }
  if ((Boolean(state?.signOutLink) || LOGGED_IN_TEXT_RE.test(text)) && !hasPasswordField && !hasLoginForm) {
    return { kind: 'logged_in', message: 'signed in' };
  }
  if (LOGIN_FAILED_RE.test(`${text}\n${errorText}`)) {
    return { kind: 'login_failed', message: 'invalid email or password' };
  }
  if (RATE_LIMITED_RE.test(`${text}\n${errorText}`)) {
    return { kind: 'rate_limited', message: 'site shows rate-limit notice' };
  }
  if (hasPasswordField || hasLoginForm) {
    return { kind: 'logged_out', message: 'login form present' };
  }
  return { kind: 'logged_out', message: 'not signed in' };
}

/**
 * 汇总批量结果，便于任务回执和告警判断。
 */
export function summarizeResults(results) {
  const list = Array.isArray(results) ? results : [];
  const count = (status) => list.filter((r) => r && r.status === status).length;
  const loggedInCount = count('logged_in');
  const loggedOutCount = count('logged_out');
  const needHumanCount = count('need_human');
  const failedCount = list.filter((r) => r && !['logged_in', 'logged_out', 'need_human'].includes(r.status)).length;
  let status = 'ok';
  if (needHumanCount > 0) status = 'need_human';
  else if (failedCount > 0) status = 'failed';
  else if (loggedOutCount > 0) status = 'login_required';
  return {
    status,
    total: list.length,
    loggedInCount,
    loggedOutCount,
    needHumanCount,
    failedCount,
    sites: list,
  };
}

export function buildRemoteUiHint({ site, domain, accountRef, url, step = 'verify' } = {}) {
  return {
    reason: step,
    site,
    domain,
    accountRef,
    url: url || null,
    steps: [
      '登录 skill 正在保持有头 Chrome 窗口在前台并等待验证通过',
      '对同一终端调用 system.remote_ui action=observe 获取整屏截图（或 browser 截图）',
      '识别 Cloudflare/Turnstile/登录验证码位置后调用 system.remote_ui action=act，commands 中用 click/type/paste 完成验证',
      '验证通过后登录 skill 会自动继续并复核 dashboard 登录态',
    ],
    observeParams: { action: 'observe', dryRun: true },
    actExample: {
      action: 'act',
      commands: ['click 640 420', 'wait 1500'],
      dryRun: false,
    },
  };
}
