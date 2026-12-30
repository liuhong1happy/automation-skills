// skill: auto24rw.account_register@0.1.0
//
// AUTO24.rw（auto24.rw，Next.js + GraphQL）邮箱注册/验证/登录（纯 HTTP，不启动浏览器）：
//   action=register      GraphQL Signup(input:{name,email,phoneNumber:{code,number},password})
//                        密码必须 8+ 位且含大写、小写、数字、特殊字符
//   action=verify_email  GET verifyUrl（https://auto24.rw/email-verify/<token>），页面 SSR 即完成验证
//   action=resend_email  GraphQL ResendVerificationEmail(email)
//   action=login         GraphQL Login(input:{email,password,rememberMe})，请求头 user-role: client
//                        （缺这个头会返回 Invalid user role）
//
// dryRun 默认 true；口令不写日志、不返回；返回结果不含 accessToken/refreshToken。
//
// 错误码：invalid_params / missing_credentials / network_error /
//         register_failed / email_verify_failed / login_failed。

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ParamError,
  SITE,
  buildResult,
  extractVerifyUrlToken,
  normalizeParams,
  pickSecret,
} from './lib.mjs';

export const id = 'auto24rw.account_register';
export const version = '0.1.0';

const SIGNUP_MUTATION = `mutation Signup($input: SignupInput!) {
  signup(input: $input) { error message success }
}`;
const RESEND_MUTATION = `mutation ResendVerificationEmail($email: String!) {
  resendVerificationEmail(email: $email) { error message success }
}`;
const VERIFY_MUTATION = `mutation VerifyEmail($token: String!) {
  verifyEmail(token: $token) { error message success }
}`;
const LOGIN_MUTATION = `mutation Login($input: LoginInput!) {
  login(input: $input) { accessToken error message refreshToken success user { _id email name role isVerified } }
}`;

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

function baseHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Origin: SITE.origin,
    Referer: `${SITE.origin}/`,
    'User-Agent': 'Mozilla/5.0 (compatible; ops-automation/1.0)',
  };
}

async function gql(ctx, options, query, variables, extraHeaders = {}) {
  const { sdk, signal } = ctx;
  const timeout = AbortSignal.timeout(Math.min(options.timeoutMs, 25000));
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const p = fetch(SITE.graphqlUrl, {
      method: 'POST',
      headers: { ...baseHeaders(), ...extraHeaders },
      body: JSON.stringify({ query, variables }),
      signal: combined,
    });
    res = await (sdk?.abortable ? sdk.abortable(p, signal) : p);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
    throw new sdk.SkillError('network_error', `请求 AUTO24.rw GraphQL 失败：${error?.message ?? error}`);
  }
  const text = await res.text().catch(() => '');
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  return { status: res.status, payload: payload || {}, text: text.slice(0, 300) };
}

function gqlError(payload) {
  const errs = Array.isArray(payload?.errors) ? payload.errors : [];
  const first = errs[0];
  if (first) {
    const msg = typeof first.message === 'string' ? first.message : '';
    return msg || String(first.extensions?.code || 'graphql_error');
  }
  return '';
}

async function verifyEmailUrl(ctx, options) {
  const { sdk, signal } = ctx;
  const timeout = AbortSignal.timeout(Math.min(options.timeoutMs, 25000));
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const p = fetch(options.verifyUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      },
      signal: combined,
    });
    res = await (sdk?.abortable ? sdk.abortable(p, signal) : p);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
    throw new sdk.SkillError('network_error', `打开 AUTO24.rw 验证链接失败：${error?.message ?? error}`);
  }
  return { status: res.status, html: await res.text().catch(() => '') };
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
        '缺少 AUTO24.rw 口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有 auto24rw-<localpart> 或匹配该邮箱的条目',
      );
    }
  }

  if (options.dryRun) {
    return buildResult({
      email: options.email,
      name: options.name,
      action: options.action,
      status: 'dry_run_ready',
      dryRun: true,
      nextStep: options.action === 'register'
        ? '设置 dryRun=false 调用 AUTO24.rw GraphQL signup（密码需含大小写/数字/特殊字符）'
        : '设置 dryRun=false 执行',
    });
  }

  if (options.action === 'register') {
    log(ctx, 'info', `AUTO24.rw register ${options.email}`);
    const { payload, text } = await gql(ctx, options, SIGNUP_MUTATION, {
      input: {
        name: options.name,
        email: options.email,
        phoneNumber: { code: options.phoneCode, number: options.phone },
        password,
      },
    });
    const out = payload?.data?.signup;
    if (out && out.success === true) {
      return buildResult({
        email: options.email,
        name: options.name,
        action: 'register',
        status: 'email_verification_sent',
        nextStep: '去该邮箱查 Auto24 验证邮件（发件人 noreply@auto24.africa，通常在垃圾箱），把 https://auto24.rw/email-verify/<token> 链接作为 verifyUrl 运行 action=verify_email',
      });
    }
    const msg = (out && (out.message || out.error)) || gqlError(payload) || text;
    throw new sdk.SkillError('register_failed', `AUTO24.rw 注册失败：${String(msg).slice(0, 240)}`);
  }

  if (options.action === 'resend_email') {
    const { payload, text } = await gql(ctx, options, RESEND_MUTATION, { email: options.email });
    const out = payload?.data?.resendVerificationEmail;
    if (out && out.success === true) {
      return buildResult({
        email: options.email,
        action: 'resend_email',
        status: 'email_verification_sent',
        nextStep: '查收验证邮件并用 action=verify_email 验证',
      });
    }
    const msg = (out && (out.message || out.error)) || gqlError(payload) || text;
    throw new sdk.SkillError('register_failed', `AUTO24.rw 重发验证邮件失败：${String(msg).slice(0, 240)}`);
  }

  if (options.action === 'verify_email') {
    log(ctx, 'info', `AUTO24.rw verify_email ${options.email}`);
    const token = extractVerifyUrlToken(options.verifyUrl);
    if (!token) throw new sdk.SkillError('invalid_params', '无法从 verifyUrl 中解析出验证 token');
    const { payload, text } = await gql(ctx, options, VERIFY_MUTATION, { token });
    const out = payload?.data?.verifyEmail;
    if (out && out.success === true) {
      return buildResult({
        email: options.email,
        action: 'verify_email',
        status: 'email_verified',
        emailVerified: true,
        nextStep: '可用 action=login 验证登录',
      });
    }
    const msg = (out && (out.message || out.error)) || gqlError(payload) || text;
    throw new sdk.SkillError('email_verify_failed', `AUTO24.rw 邮箱验证失败：${String(msg).slice(0, 240)}`);
  }

  // login
  log(ctx, 'info', `AUTO24.rw login ${options.email}`);
  const { payload, text } = await gql(ctx, options, LOGIN_MUTATION, {
    input: { email: options.email, password, rememberMe: true },
  }, { 'user-role': 'client' });
  const out = payload?.data?.login;
  if (out && out.success === true) {
    const user = out.user || {};
    return buildResult({
      email: options.email,
      name: user.name || options.name,
      action: 'login',
      status: 'login_ok',
      emailVerified: user.isVerified === true,
      loggedIn: true,
    });
  }
  const msg = (out && (out.message || out.error)) || gqlError(payload) || text;
  if (/not\s+verified|EMAIL_NOT_VERIFIED/i.test(String(msg))) {
    return buildResult({
      email: options.email,
      action: 'login',
      status: 'email_not_verified',
      emailVerified: false,
      loggedIn: false,
      nextStep: '邮箱未验证：查收 Auto24.rw 验证邮件（可能在垃圾箱），用 action=verify_email 验证后再登录',
    });
  }
  throw new sdk.SkillError('login_failed', `AUTO24.rw 登录失败：${String(msg).slice(0, 240)}`);
}
