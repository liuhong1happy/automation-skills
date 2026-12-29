// africar.account_register 的纯函数与本地凭据读取。
//
// 不 import 浏览器或 sidecar 内部模块，`node --test` 可直接跑。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSiteConfig, SITE_IDS, SITES } from './sites.mjs';
import { InputError, invalid } from './errors.mjs';

export { InputError };

export const SKILL_ID = 'africar.account_register';
export const DEFAULT_NAME = '刘红';
export const DEFAULT_GMAIL_PROFILE = 'gmail-main';
export const DEFAULT_ACTIVATION_TIMEOUT_SEC = 120;
export const DEFAULT_TIMEOUT_MS = 300000;
export const TIMEOUT_MIN_MS = 15000;
export const TIMEOUT_MAX_MS = 900000;
export const ACTIVATION_TIMEOUT_MIN_SEC = 10;
export const ACTIVATION_TIMEOUT_MAX_SEC = 600;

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
 * 密码不走任务参数：只从本机 ~/.ops/secrets/sites.json 读取（见 loadRegistrationCredentials）。
 */
export function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : Object.assign({}, raw);
  const config = getSiteConfig(input.site);
  if (!config) {
    throw invalid(`site must be one of: ${SITE_IDS.join(', ')}`);
  }

  const email = optionalText(input.email, 'email', 160);
  if (!email) throw invalid('email is required');
  if (!EMAIL_RE.test(email)) throw invalid(`email is not a valid address: ${email}`);

  // 可选密码（后台注册表单填写）；未传时从终端本机 ~/.ops/secrets/sites.json 读取。
  // 不 trim：密码里的空格可能是有意义的；只校验类型与长度。
  let password = null;
  if (input.password !== undefined && input.password !== null && input.password !== '') {
    if (typeof input.password !== 'string') throw invalid('password must be a string');
    if (input.password.length > 256) throw invalid('password is too long (max 256)');
    password = input.password;
  }

  const name = optionalText(input.name, 'name', 80) ?? DEFAULT_NAME;
  const phone = optionalText(input.phone, 'phone', 40) ?? '';

  const accountRef = optionalText(input.accountRef, 'accountRef', 128);
  if (accountRef && !PROFILE_RE.test(accountRef)) {
    throw invalid('accountRef must match A-Za-z0-9_- (max 128)');
  }

  const gmailProfile = optionalText(input.gmailProfile, 'gmailProfile', 128) ?? DEFAULT_GMAIL_PROFILE;
  if (!PROFILE_RE.test(gmailProfile)) {
    throw invalid('gmailProfile must match A-Za-z0-9_- (max 128)');
  }

  const activationTimeoutSec = clamp(
    asInteger(input.activationTimeoutSec, DEFAULT_ACTIVATION_TIMEOUT_SEC),
    ACTIVATION_TIMEOUT_MIN_SEC,
    ACTIVATION_TIMEOUT_MAX_SEC,
  );
  const timeoutMs = clamp(
    asInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS),
    TIMEOUT_MIN_MS,
    TIMEOUT_MAX_MS,
  );

  return {
    site: config.key,
    config,
    email,
    password,
    name,
    phone,
    newsletter: asBoolean(input.newsletter, false),
    accountRef: accountRef ?? config.accountRef,
    gmailProfile,
    autoActivate: asBoolean(input.autoActivate, true),
    headless: asBoolean(input.headless, false),
    leaveOpen: asBoolean(input.leaveOpen, true),
    activationTimeoutSec,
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
 * 找注册密码，绝不回传/打印密码本身以外的信息。
 * 优先级：
 *   1. sites.json[<site>]（已注册过该站时直接复用）
 *   2. sites.json[registration]（通用注册账号）
 *   3. 任一 AfriCar 国家站且 username 与 email 相同的条目（已有账号共用同一口令）
 */
export function loadRegistrationCredentials({ site, email, env, home } = {}) {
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

export const EMAIL_TAKEN_RE = /(?:n['’]est pas disponible|has already been taken|already been taken|already in use|already exists|déjà (?:utilisé|utilisée|pris|prise|enregistré|enregistrée|existe)|existe déjà|est déjà utilisé|já (?:está em uso|existe)|is not available|email (?:address )?is (?:already )?(?:taken|registered))/i;

export const CONFIRMATION_REQUIRED_RE = /(?:confirmation (?:link|email|e-?mail|lien|instructions)|confirm your (?:email|e-?mail|account|address)|confirmez (?:votre|ton) (?:adresse|compte|e-?mail)|activer (?:votre|ton) compte|vérifiez (?:votre|ton) (?:boîte|adresse|e-?mail)|vérifiez vos e-?mails|check your (?:e-?mail|inbox)|cliquez sur le lien|click (?:on )?the link|un (?:e-?mail|courriel) (?:de confirmation )?vous a été envoyé|e-?mail de confirmation|we(?:'ve| have) sent (?:you )?(?:a|an) (?:confirmation )?(?:email|link)|enviamos um e-?mail|confirme seu e-?mail|activation e-?mail|email to activate|link to activate|account (?:is )?not confirmed|must be confirmed before)/i;

export const REGISTRATION_SUCCESS_RE = /(?:signé avec succès|connecté avec succès|inscription réussie|compte créé|bienvenue|registrado com sucesso|conta criada|successfully signed up|signed up successfully|welcome|account created|registered successfully|registration successful)/i;

export const LOGIN_FAILED_RE = /(?:login ou mot de passe incorrect|mot de passe (?:est )?incorrect|identifiants (?:invalides|incorrects)|invalid (?:email|login) or password|invalid credentials|wrong password|e-?mail ou mot de passe incorrect|usuário ou senha inválidos|credenciais inválidas)/i;

export const RATE_LIMITED_RE = /(?:too many requests|rate limit|trop de demandes|trop de tentatives|demasiados pedidos|muitos pedidos)/i;

export const CAPTCHA_RE = /(?:captcha|turnstile|vérifiez que vous n['’]êtes pas un robot|verify you are human|正在进行安全验证|just a moment|checking your browser|请稍候…|attention required)/i;

/**
 * 判定一次登录/注册提交后的页面状态。
 *
 * @param {{url?: string, bodyText?: string, signOutLink?: boolean, hasLoginForm?: boolean, hasPasswordField?: boolean}} state
 * @returns {{kind: 'logged_in'|'email_taken'|'confirmation_required'|'need_human'|'rate_limited'|'login_failed'|'form_error'|'unknown', message: string}}
 */
export function classifyAuthOutcome(state) {
  const url = typeof state?.url === 'string' ? state.url : '';
  const text = typeof state?.bodyText === 'string' ? state.bodyText : '';
  const hasPasswordField = Boolean(state?.hasPasswordField);
  const hasLoginForm = Boolean(state?.hasLoginForm);

  // 验证挑战页可能停在 /dashboard URL 上（Cloudflare 渲染挑战时地址不变），
  // 必须先于 logged_in/email_taken 等判定，避免把 /dashboard 挑战页误判为已登录。
  if (CAPTCHA_RE.test(text)) {
    return { kind: 'need_human', message: 'verification challenge present' };
  }
  if ((Boolean(state?.signOutLink) || LOGGED_IN_TEXT_RE.test(text)) && !hasPasswordField && !hasLoginForm) {
    return { kind: 'logged_in', message: REGISTRATION_SUCCESS_RE.test(text) ? 'registered and signed in' : 'signed in' };
  }
  if (EMAIL_TAKEN_RE.test(text)) {
    return { kind: 'email_taken', message: 'email is already registered on this site' };
  }
  if (CONFIRMATION_REQUIRED_RE.test(text)) {
    return { kind: 'confirmation_required', message: 'site requires email confirmation' };
  }
  if (LOGIN_FAILED_RE.test(text)) {
    return { kind: 'login_failed', message: 'invalid email or password' };
  }
  if (RATE_LIMITED_RE.test(text)) {
    return { kind: 'rate_limited', message: 'site shows rate-limit notice' };
  }
  if (hasPasswordField || hasLoginForm) {
    return { kind: 'form_error', message: 'form was returned with validation errors' };
  }
  return { kind: 'unknown', message: 'unrecognized page state' };
}

// ---------------------------------------------------------------------------
// 激活邮件解析
// ---------------------------------------------------------------------------

export function gmailSearchQueries(config) {
  const domain = config?.domain ?? '';
  const name = config?.name ?? '';
  const parts = [];
  if (domain) parts.push(`from:${domain}`);
  if (name) parts.push(`"${name}"`);
  parts.push('from:africargroup.com');
  return [
    `in:anywhere newer_than:2d (${parts.join(' OR ')})`,
    `in:anywhere newer_than:2d ${domain}`,
    `in:anywhere newer_than:2d (confirmation OR activate OR activation OR confirmer) ${domain}`,
    `in:anywhere newer_than:2d (reset OR password OR réinitialiser) ${domain}`,
  ];
}

export function decodeMailLink(raw) {
  if (typeof raw !== 'string') return null;
  const decoded = raw.trim().replace(/&amp;/gi, '&');
  if (!decoded) return null;
  let url;
  try {
    url = new URL(decoded);
  } catch {
    return null;
  }
  if ((/^(?:www\.)?google\.com$/i.test(url.hostname)) && url.pathname === '/url') {
    const target = url.searchParams.get('q') || url.searchParams.get('url');
    if (target && /^https?:\/\//i.test(target)) {
      try {
        url = new URL(target);
      } catch {
        return null;
      }
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url;
}

function hostMatchesDomain(hostname, domain) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const root = String(domain || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (!host || !root) return false;
  return host === root || host.endsWith(`.${root}`);
}

const EXCLUDED_LINK_HOSTS = [
  'google.com', 'googleusercontent.com', 'gstatic.com', 'doubleclick.net',
  'facebook.com', 'facebookmail.com', 'twitter.com', 'x.com', 'instagram.com',
  'linkedin.com', 'youtube.com', 'pinterest.com', 'tiktok.com', 'apple.com',
];

function isExcludedHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return EXCLUDED_LINK_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

const ACTIVATION_PATH_RE = /(?:confirm|confirmation|activate|activation|verify|verification|validate|validation|token|email[_-]?verification|account[_-]?verification|password|reset|r[eé]initialis|reinitialis|redefinir|redefini|recuperar|restablecer)/i;
const IGNORE_PATH_RE = /(?:unsubscribe|desinscri|désinscri|preferences|privacy|confidentialit|terms|conditions|help|support|contact|abmelden|optout)/i;

/**
 * 从邮件正文链接里选最可能是激活/确认链接的一个。
 * 只返回站点域名内的 http(s) 链接；找不到返回 null。
 *
 * @param {Array<string|{href?: string, text?: string}>} links
 * @param {{domain: string}} config
 * @returns {{href: string, score: number, text: string}|null}
 */
export function pickActivationLink(links, config) {
  const domain = config?.domain ?? '';
  let best = null;
  for (const item of Array.isArray(links) ? links : []) {
    const rawHref = typeof item === 'string' ? item : item?.href;
    const text = typeof item === 'object' && item && typeof item.text === 'string' ? item.text : '';
    const url = decodeMailLink(rawHref);
    if (!url) continue;
    if (isExcludedHost(url.hostname)) continue;
    if (!hostMatchesDomain(url.hostname, domain)) continue;

    const pathAndQuery = `${url.pathname}${url.search}`;
    if (IGNORE_PATH_RE.test(pathAndQuery) && !ACTIVATION_PATH_RE.test(pathAndQuery)) continue;

    let score = 100;
    if (ACTIVATION_PATH_RE.test(pathAndQuery)) score += 50;
    if (/confirmation_token|confirmation|token|activate|activation|verify/i.test(url.search)) score += 10;
    if (/(?:confirm|confirmer|activer|activate|verify|vérifier|valid)/i.test(text)) score += 20;
    if (url.pathname === '/' || url.pathname === '') score -= 20;

    if (!best || score > best.score) {
      best = { href: url.href, score, text };
    }
  }
  return best;
}

const CODE_RE = /(?:code|otp|pin|verification|vérification|verificação|código|code de)[^\d]{0,40}(\d{4,8})\b/i;

export function extractActivationCode(text) {
  if (typeof text !== 'string') return null;
  const match = CODE_RE.exec(text);
  return match ? match[1] : null;
}

export function maskEmail(email) {
  if (typeof email !== 'string') return '';
  const [local, domain] = email.split('@');
  if (!local || !domain) return '';
  const shown = local.length <= 2 ? local[0] : `${local[0]}***${local[local.length - 1]}`;
  return `${shown}@${domain}`;
}

export function isAfricarConfig(config) {
  return Boolean(config && SITES[config.key]);
}


export function buildRemoteUiHint({ site, domain, accountRef, url } = {}) {
  return {
    site,
    domain,
    accountRef,
    url: url || null,
    steps: [
      '注册 skill 已结束，并把有头 Chrome 窗口保留在终端桌面（使用该站持久 profile）',
      '对同一终端调用 system.remote_ui action=observe 获取整屏截图',
      '识别 Cloudflare/Turnstile 验证框后调用 system.remote_ui action=act，commands 中用 click 完成验证',
      `验证通过后重新执行 africar.account_register site=${site || '<site>'} accountRef=${accountRef || '<accountRef>'}（会关闭保留窗口并继续注册）`,
    ],
    observeParams: { action: 'observe', dryRun: true },
    actExample: { action: 'act', commands: ['click 272 430', 'wait 6000'], dryRun: false },
  };
}
