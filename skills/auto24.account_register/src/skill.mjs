// skill: auto24.account_register@0.1.0
//
// AUTO24（ci / ma / sn / za）邮箱注册与登录（纯 HTTP API，不启动浏览器）：
//   action=register      POST {api}/api/auth/register {email,password,name,code,number}
//                        → 返回成功即发了一封验证邮件（noreply@auto24.africa，主题 Auto24 user verification request）
//   action=verify_email  用参数 verifyUrl（邮件里的链接，可能含 /undefined/user/<jwt>）或 token
//                        抽 JWT 后 GET {api}/api/auth/verify-email/<token>
//   action=resend_email  POST {api}/api/auth/get-email-verification-token {email}
//   action=login         POST {api}/api/auth/login {email,password} → 只回登录状态，不回传 token
//
// dryRun 默认 true（register/resend/verify 不真正发请求；login 同理）。
// 口令与 token 不写日志、不返回结果。
//
// 错误码：invalid_params / missing_credentials / network_error /
//         duplicate_user / register_failed / email_verify_failed / login_failed。

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ParamError,
  buildResult,
  normalizeParams,
  pickSecret,
} from './lib.mjs';

export const id = 'auto24.account_register';
export const version = '0.1.0';

function log(ctx, level, message) {
  try { ctx.log?.(level, message); } catch { /* ignore */ }
}

async function resolvePassword(options) {
  if (options.password) return options.password;
  let secrets = null;
  try {
    secrets = JSON.parse(await readFile(path.join(os.homedir(), '.ops', 'secrets', 'sites.json'), 'utf8'));
  } catch { secrets = null; }
  return pickSecret(secrets, { email: options.email });
}

async function apiRequest(ctx, options, method, pathname, body) {
  const url = `${options.config.apiBase}${pathname}`;
  const { sdk, signal } = ctx;
  const timeout = AbortSignal.timeout(Math.min(options.timeoutMs, 25000));
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Origin: options.config.origin,
    Referer: `${options.config.origin}/en/`,
    'User-Agent': 'Mozilla/5.0 (compatible; ops-automation/1.0)',
  };
  let res;
  try {
    const p = fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: combined,
    });
    res = await (sdk?.abortable ? sdk.abortable(p, signal) : p);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
    throw new sdk.SkillError('network_error', `请求 AUTO24 接口失败：${error?.message ?? error}`);
  }
  let data = null;
  const text = await res.text().catch(() => '');
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  return { status: res.status, data: data || {}, text: text.slice(0, 300) };
}

function errText(data) {
  if (!data) return '';
  const msg = data.msg ?? data.message ?? '';
  if (typeof msg === 'string') return msg.slice(0, 200);
  if (msg && typeof msg === 'object') return (msg.en || msg.fr || JSON.stringify(msg)).slice(0, 200);
  return String(data.code || '').slice(0, 100);
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof ParamError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }

  let password = '';
  if (options.action === 'register' || options.action === 'login') {
    password = await resolvePassword(options).catch(() => '');
    if (!password) {
      throw new sdk.SkillError(
        'missing_credentials',
        '缺少 AUTO24 口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有匹配该邮箱的条目',
      );
    }
  }

  if (options.dryRun) {
    return buildResult({
      site: options.site,
      email: options.email,
      name: options.name,
      action: options.action,
      status: 'dry_run_ready',
      dryRun: true,
      nextStep: options.action === 'register'
        ? '设置 dryRun=false 调用 AUTO24 注册接口（会发一封验证邮件）'
        : '设置 dryRun=false 执行',
    });
  }

  if (options.action === 'register') {
    log(ctx, 'info', `AUTO24 register ${options.email} @ ${options.site}`);
    const { status, data } = await apiRequest(ctx, options, 'POST', options.config.registerPath, {
      email: options.email,
      password,
      name: options.name,
      code: options.phoneCode,
      number: options.phone,
    });
    if (status >= 200 && status < 300 && data.status === true) {
      return buildResult({
        site: options.site,
        email: options.email,
        name: options.name,
        action: 'register',
        status: 'email_verification_sent',
        emailVerified: false,
        nextStep: '去该邮箱查 Auto24 验证邮件（可能在垃圾箱），把邮件里的验证链接作为 verifyUrl 再次运行 action=verify_email',
      });
    }
    if (status === 409 || data.code === 'DuplicateUser') {
      throw new sdk.SkillError('duplicate_user', '该邮箱或手机号在 AUTO24 已注册（DuplicateUser）；可改用 action=login 或 resend_email');
    }
    throw new sdk.SkillError('register_failed', `AUTO24 注册失败（HTTP ${status}）：${errText(data)}`);
  }

  if (options.action === 'resend_email') {
    const { status, data } = await apiRequest(ctx, options, 'POST', options.config.resendEmailPath, { email: options.email });
    if (status >= 200 && status < 300 && data.status === true) {
      return buildResult({
        site: options.site,
        email: options.email,
        action: 'resend_email',
        status: 'email_verification_sent',
        emailVerified: false,
        nextStep: '查收验证邮件并用 action=verify_email 验证',
      });
    }
    throw new sdk.SkillError('register_failed', `AUTO24 重发验证邮件失败（HTTP ${status}）：${errText(data)}`);
  }

  if (options.action === 'verify_email') {
    const pathname = `${options.config.verifyEmailPath}/${encodeURIComponent(options.token)}`;
    const { status, data } = await apiRequest(ctx, options, 'GET', pathname);
    if (status >= 200 && status < 300 && data.status === true) {
      return buildResult({
        site: options.site,
        email: options.email,
        action: 'verify_email',
        status: 'email_verified',
        emailVerified: true,
        nextStep: '可用 action=login 验证登录',
      });
    }
    throw new sdk.SkillError('email_verify_failed', `AUTO24 邮箱验证失败（HTTP ${status}）：${errText(data)}`);
  }

  // login
  const { status, data } = await apiRequest(ctx, options, 'POST', options.config.loginPath, {
    email: options.email,
    password,
  });
  if (status >= 200 && status < 300 && data.status === true) {
    const user = data.user || {};
    return buildResult({
      site: options.site,
      email: options.email,
      name: user.name || options.name,
      action: 'login',
      status: 'login_ok',
      emailVerified: user.emailVerified === true,
      phoneNumberVerified: user.phoneNumberVerified === true,
      loggedIn: true,
    });
  }
  if (status === 406 || data.code === 'verifyEmail') {
    return buildResult({
      site: options.site,
      email: options.email,
      action: 'login',
      status: 'email_not_verified',
      emailVerified: false,
      loggedIn: false,
      nextStep: '邮箱未验证：查收 Auto24 验证邮件（可能在垃圾箱），用 action=verify_email 验证后再登录',
    });
  }
  throw new sdk.SkillError('login_failed', `AUTO24 登录失败（HTTP ${status}）：${errText(data)}`);
}
