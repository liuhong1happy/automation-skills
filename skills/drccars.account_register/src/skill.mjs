// skill: drccars.account_register@0.2.0
//
// DRCCARS（www.drccars.com，Next.js + Supabase Auth）邮箱注册/验证/登录（纯 HTTP）：
//   action=register      POST {supabase}/auth/v1/signup?redirect_to=https://www.drccars.com/login
//                        data={full_name,role,phone,whatsapp}；成功无 session（需邮箱确认）
//   action=verify_email  打开邮件里的 {supabase}/auth/v1/verify?token=...&type=signup&redirect_to=...
//                        返回 200/30x（跳到 /login#access_token=...）即邮箱已验证
//   action=resend_email  POST {supabase}/auth/v1/resend {type:signup,email}
//   action=login         POST {supabase}/auth/v1/token?grant_type=password {email,password}
//   action=login_browser 持久 Chrome profile 打开 /login 填表登录，保存 Supabase 会话 cookie
//                        （供 drccars.listing_publish 复用已登录 profile；profile=accountRef）
//
// dryRun 默认 true；口令与 access_token 不写日志、不返回。
// 错误码：invalid_params / missing_credentials / network_error / duplicate_user /
//         register_failed / email_verify_failed / login_failed。

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ParamError,
  SITE,
  buildResult,
  normalizeParams,
  pickSecret,
} from './lib.mjs';

export const id = 'drccars.account_register';
export const version = '0.2.0';

function log(ctx, level, message) { try { ctx.log?.(level, message); } catch { /* ignore */ } }

async function resolvePassword(options) {
  if (options.password) return options.password;
  let secrets = null;
  try {
    secrets = JSON.parse(await readFile(path.join(os.homedir(), '.ops', 'secrets', 'sites.json'), 'utf8'));
  } catch { secrets = null; }
  return pickSecret(secrets, { email: options.email });
}

function supabaseHeaders(extra = {}) {
  return {
    apikey: SITE.anonKey,
    Authorization: `Bearer ${SITE.anonKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': 'Mozilla/5.0 (compatible; ops-automation/1.0)',
    ...extra,
  };
}

async function sbRequest(ctx, options, method, pathname, body) {
  const { sdk, signal } = ctx;
  const timeout = AbortSignal.timeout(Math.min(options.timeoutMs, 25000));
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const p = fetch(`${SITE.supabaseUrl}${pathname}`, {
      method,
      headers: supabaseHeaders(),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: combined,
    });
    res = await (sdk?.abortable ? sdk.abortable(p, signal) : p);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
    throw new sdk.SkillError('network_error', `请求 DRCCARS Supabase 失败：${error?.message ?? error}`);
  }
  const text = await res.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  return { status: res.status, data: data || {}, text: text.slice(0, 300) };
}

function errMsg(data) {
  if (!data || typeof data !== 'object') return '';
  return String(data.msg || data.message || data.error_description || data.error || '').slice(0, 240);
}

async function verifyEmailLink(ctx, options) {
  const { sdk, signal } = ctx;
  const timeout = AbortSignal.timeout(Math.min(options.timeoutMs, 25000));
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const p = fetch(options.verifyUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        apikey: SITE.anonKey,
        Authorization: `Bearer ${SITE.anonKey}`,
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      },
      signal: combined,
    });
    res = await (sdk?.abortable ? sdk.abortable(p, signal) : p);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
    throw new sdk.SkillError('network_error', `打开 DRCCARS 验证链接失败：${error?.message ?? error}`);
  }
  const location = res.headers.get('location') || '';
  const body = await res.text().catch(() => '');
  return { status: res.status, location, body: body.slice(0, 400) };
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
  if (options.action === 'register' || options.action === 'login' || options.action === 'login_browser') {
    password = await resolvePassword(options).catch(() => '');
    if (!password) {
      throw new sdk.SkillError(
        'missing_credentials',
        '缺少 DRCCARS 口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有匹配该邮箱的条目',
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
        ? '设置 dryRun=false 调用 Supabase signup（会发确认邮件到该邮箱）'
        : options.action === 'login_browser'
          ? `设置 dryRun=false 在持久 Chrome profile ${options.accountRef} 中登录并保存会话`
          : '设置 dryRun=false 执行',
    });
  }

  if (options.action === 'register') {
    log(ctx, 'info', `DRCCARS register ${options.email}`);
    const redirect = encodeURIComponent(`${SITE.origin}/login`);
    const { status, data } = await sbRequest(ctx, options, 'POST', `/auth/v1/signup?redirect_to=${redirect}`, {
      email: options.email,
      password,
      data: {
        full_name: options.name,
        role: options.role,
        phone: options.phone,
        whatsapp: options.phone,
      },
    });
    if (status >= 200 && status < 300 && data && data.id) {
      if (data.session && data.session.access_token) {
        return buildResult({
          email: options.email,
          name: options.name,
          action: 'register',
          status: 'registered',
          emailVerified: true,
          loggedIn: true,
          nextStep: '注册即登录（项目未开启邮箱确认）',
        });
      }
      return buildResult({
        email: options.email,
        name: options.name,
        action: 'register',
        status: 'email_verification_sent',
        nextStep: '去该邮箱查 DRCCARS 确认邮件（发件人 DRCCARS <no-reply@drccars.com>，主题 Confirm your signup – DRCCARS，通常在垃圾箱），把邮件里的 https://xompnitfkbzemypknwbs.supabase.co/auth/v1/verify?... 链接作为 verifyUrl 运行 action=verify_email',
      });
    }
    const msg = errMsg(data);
    if (status === 422 || /already|registered|exists/i.test(msg + ' ' + JSON.stringify(data.code || ''))) {
      throw new sdk.SkillError('duplicate_user', `该邮箱在 DRCCARS 可能已注册：${msg || status}`);
    }
    throw new sdk.SkillError('register_failed', `DRCCARS 注册失败（HTTP ${status}）：${msg || JSON.stringify(data).slice(0, 200)}`);
  }

  if (options.action === 'resend_email') {
    const { status, data } = await sbRequest(ctx, options, 'POST', '/auth/v1/resend', {
      type: 'signup',
      email: options.email,
    });
    if (status >= 200 && status < 300) {
      return buildResult({
        email: options.email,
        action: 'resend_email',
        status: 'email_verification_sent',
        nextStep: '查收确认邮件并用 action=verify_email 验证',
      });
    }
    throw new sdk.SkillError('register_failed', `DRCCARS 重发确认邮件失败（HTTP ${status}）：${errMsg(data)}`);
  }

  if (options.action === 'verify_email') {
    log(ctx, 'info', `DRCCARS verify_email ${options.email}`);
    const { status, location, body } = await verifyEmailLink(ctx, options);
    if ((status >= 200 && status < 400) && (/access_token=|login/.test(location) || /access_token=|redirect/i.test(body) || status === 200)) {
      return buildResult({
        email: options.email,
        action: 'verify_email',
        status: 'email_verified',
        emailVerified: true,
        nextStep: '可用 action=login 验证登录',
      });
    }
    throw new sdk.SkillError('email_verify_failed', `DRCCARS 邮箱验证失败（HTTP ${status}）：链接可能已过期或已被使用`);
  }

  if (options.action === 'login_browser') {
    log(ctx, 'info', `DRCCARS login_browser ${options.email} profile=${options.accountRef}`);
    const { signal } = ctx;
    let handle = null;
    let launchPromise = null;
    try {
      const profileDir = sdk.ensureProfileDir(options.accountRef);
      launchPromise = sdk.launchChrome({ profileDir, headless: options.headless });
      launchPromise.then((late) => {
        if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      }, () => {});
      try {
        handle = await sdk.abortable(launchPromise, signal);
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
        throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
      }
      const page = handle.page ?? handle.context?.pages?.()[0] ?? (await sdk.abortable(handle.context.newPage(), signal));
      try {
        await sdk.abortable(page.goto(`${SITE.origin}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 }), signal);
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'aborted') throw error;
        throw new sdk.SkillError('page_load_timeout', `打开 DRCCARS 登录页失败：${error?.message ?? error}`);
      }
      await sdk.abortable(sdk.sleep(2500), signal);
      const ready = await page.locator('input[type="email"]').count().catch(() => 0);
      if (!ready) throw new sdk.SkillError('selector_timeout', 'DRCCARS 登录页未出现邮箱输入框');
      // 处理 Cookie 同意横幅（不遮挡时也可跳过）。
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find((x) => /^\s*(Accepter|Accept|J'accepte)\s*$/i.test(x.textContent || ''));
        if (b) b.click();
      }).catch(() => {});
      await sdk.abortable(sdk.sleep(600), signal);
      await page.locator('input[type="email"]').first().fill(options.email);
      await page.locator('input[type="password"]').first().fill(password);
      await page.evaluate(() => {
        const form = document.querySelector('form');
        const btn = form && [...form.querySelectorAll('button')].find((x) => x.type === 'submit'
          || /connexion|sign in|log in|se connecter/i.test(x.textContent || ''));
        if (btn) btn.click();
        else if (form && form.requestSubmit) form.requestSubmit();
      });
      const end = Math.min(Date.now() + 30000, Date.now() + options.timeoutMs);
      let ok = false;
      let lastErrorText = '';
      while (Date.now() < end) {
        if (signal?.aborted) throw new sdk.AbortError();
        const cookies = await handle.context.cookies().catch(() => []);
        const hasAuth = cookies.some((c) => /^sb-.*-auth-token/.test(c.name) && c.value);
        const url = page.url();
        if (hasAuth && !/\/login(?:\?|#|$)/.test(url)) { ok = true; break; }
        const bodyText = await page.locator('body').innerText().catch(() => '');
        if (/invalid|incorrect|mot de passe|identifiants|erreur/i.test(bodyText) && /\/login/.test(url)) {
          lastErrorText = bodyText.slice(0, 160).replace(/\s+/g, ' ');
        }
        await sdk.abortable(sdk.sleep(1000), signal);
      }
      if (!ok) {
        const bodyText = await page.locator('body').innerText().catch(() => '');
        if (bodyText.toLowerCase().includes(options.email.toLowerCase()) && !(await page.locator('input[type="password"]').count().catch(() => 0))) ok = true;
      }
      if (!ok) {
        throw new sdk.SkillError('login_failed', `DRCCARS 浏览器登录未成功${lastErrorText ? `：${lastErrorText}` : '（未检测到 Supabase 会话）'}`);
      }
      // 多等一会儿让 Chrome 将 cookie 写盘，下次打开 profile 仍保持登录。
      await sdk.abortable(sdk.sleep(2500), signal);
      return buildResult({
        email: options.email,
        name: options.name,
        action: 'login_browser',
        status: 'login_ok',
        emailVerified: true,
        loggedIn: true,
        nextStep: `登录态已保存在 Chrome profile ${options.accountRef}，可运行 drccars.listing_publish（accountRef=${options.accountRef}）`,
      });
    } finally {
      if (handle) await handle.close?.().catch(() => {});
      else if (launchPromise) Promise.resolve(launchPromise).then((h) => h.close?.()).catch(() => {});
    }
  }

  // login
  log(ctx, 'info', `DRCCARS login ${options.email}`);
  const { status, data } = await sbRequest(ctx, options, 'POST', '/auth/v1/token?grant_type=password', {
    email: options.email,
    password,
  });
  if (status >= 200 && status < 300 && data && data.access_token) {
    const user = data.user || {};
    return buildResult({
      email: options.email,
      name: user.user_metadata?.full_name || options.name,
      action: 'login',
      status: 'login_ok',
      emailVerified: Boolean(user.email_confirmed_at),
      loggedIn: true,
    });
  }
  const msg = errMsg(data);
  if (/email_not_confirmed|not confirmed|confirm/i.test(`${data.error_code || ''} ${data.error || ''} ${msg}`)) {
    return buildResult({
      email: options.email,
      action: 'login',
      status: 'email_not_verified',
      emailVerified: false,
      loggedIn: false,
      nextStep: '邮箱未验证：查收 DRCCARS 确认邮件（通常在垃圾箱），用 action=verify_email 验证后再登录',
    });
  }
  throw new sdk.SkillError('login_failed', `DRCCARS 登录失败（HTTP ${status}）：${msg || JSON.stringify(data).slice(0, 200)}`);
}
