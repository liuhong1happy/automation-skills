// skill: facebook.account_login@0.1.1
//
// Facebook 账号登录/登出/登录态检查（用终端持久 Chrome profile，默认 facebook-main）。
//   - check：只读打开 /me，返回是否已登录、profile 名称与 id；
//   - login：未登录时填写邮箱/密码提交；已登录默认直接返回，force=true 先清本地会话再登录；
//   - logout：清掉该 profile 的 cookie 并回到登录页；
//   - 遇到 2FA/检查点/验证码一律返回 need_human，不自动绕过验证码；有头模式可保持窗口
//     等待人工或 system.remote_ui 完成验证（verifySeconds）。
//   - 密码只在内存中使用，不写日志、不返回结果。

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  extractProfileName,
  isAuthPath,
  isTwoStepPath,
  matchChallenge,
  matchLoginError,
  matchRisk,
  normalizeParams,
  parseProfileUrl,
} from './params.mjs';

export const id = 'facebook.account_login';
export const version = '0.1.1';

const FB_ME_URL = 'https://www.facebook.com/me';
const FB_LOGIN_URL = 'https://www.facebook.com/login';
const NAV_TIMEOUT_MAX = 45000;
const DEADLINE_RESERVE_MS = 15000;
const SUBMIT_WAIT_MS = 30000;
const CHALLENGE_NOTICE_INTERVAL_MS = 10000;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, percent, note) {
  try { ctx.progress(percent, note); } catch { /* ignore */ }
}

function toSkillError(error, sdk) {
  if (error instanceof InputError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_MAX) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function waitMs(ctx, ms) {
  try {
    await ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
  }
}

async function navigate(page, url, ctx, deadline, label) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await ctx.sdk.abortable(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
        ctx.signal,
      );
      return;
    } catch (error) {
      if (isAbort(error, ctx.sdk)) throw error;
      const message = error?.message ?? String(error);
      // Facebook 在清 cookie / 重定向时偶发 ERR_ABORTED；页面通常已经跳到目标或登录页。
      if (/ERR_ABORTED/i.test(message) && attempt === 0) {
        await waitMs(ctx, 800);
        try {
          const current = new URL(page.url());
          if (/(^|\.)facebook\.com$/i.test(current.hostname)) return;
        } catch { /* ignore */ }
        continue;
      }
      throw new ctx.sdk.SkillError('page_load_timeout', `打开 ${label} 失败：${message}`);
    }
  }
}

async function screenshot(page, artifactDir, name, ctx) {
  try {
    const file = path.join(artifactDir, name);
    await ctx.sdk.abortable(page.screenshot({ path: file, fullPage: false }), ctx.signal);
    return file;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
  }
}

async function readPage(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        };
        const alerts = [...document.querySelectorAll('[role="alert"], [role="dialog"]')]
          .map((el) => clean(el.innerText))
          .filter(Boolean)
          .join('\n')
          .slice(0, 4000);
        const captchaDom = [...document.querySelectorAll(
          'iframe[src*="recaptcha"], iframe[src*="challenges.cloudflare.com"], [data-testid*="captcha" i], #captcha',
        )].some(visible);
        return {
          url: location.href,
          title: document.title || '',
          alertText: alerts,
          bodyText: clean(document.body?.innerText || '').slice(0, 8000),
          hasLoginForm: Boolean(document.querySelector('input[name="email"], input[name="pass"], input#email, input#pass')),
          captchaDom,
        };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { url: page.url(), title: '', alertText: '', bodyText: '', hasLoginForm: false, captchaDom: false };
  }
}

async function readProfile(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const h1 = [...document.querySelectorAll('h1')].map((el) => clean(el.innerText)).find(Boolean) || '';
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
        return { h1, ogTitle, title: document.title || '' };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { h1: '', ogTitle: '', title: '' };
  }
}

function loadStoredCredentials(email) {
  const home = os.homedir();
  const files = [
    process.env.OPS_SITE_CREDENTIALS,
    path.join(process.env.OPS_HOME || path.join(home, '.ops'), 'secrets', 'sites.json'),
  ].filter(Boolean);
  const wanted = typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : '';
  for (const file of files) {
    let parsed;
    try { parsed = JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { continue; }
    if (!parsed || typeof parsed !== 'object') continue;
    const keys = ['facebook', 'facebook-main'];
    for (const key of keys) {
      const entry = parsed[key];
      if (!entry || typeof entry !== 'object') continue;
      const username = typeof entry.username === 'string' ? entry.username.trim() : '';
      const password = typeof entry.password === 'string' ? entry.password : '';
      if (!username || !password) continue;
      if (wanted && username.toLowerCase() !== wanted) continue;
      return { username, password, source: `sites.json[${key}]` };
    }
  }
  return null;
}


function summarizeProfile(state, info) {
  const { profileUrl, profileId } = parseProfileUrl(state.url);
  return {
    profileName: extractProfileName(info),
    profileUrl,
    profileId,
    url: state.url,
    title: state.title,
  };
}

async function checkSession(page, ctx, deadline) {
  progress(ctx, 15, '检查 Facebook 登录状态');
  await navigate(page, FB_ME_URL, ctx, deadline, 'Facebook /me');
  await waitMs(ctx, 3000);
  const state = await readPage(page, ctx);
  const text = `${state.alertText}\n${state.bodyText}`;
  if (isAuthPath(state.url) || (state.hasLoginForm && /登录 Facebook|Log in to Facebook|加入或登录 Facebook/i.test(state.bodyText))) {
    return { loggedIn: false, state };
  }
  if (state.captchaDom || matchChallenge(text)) {
    return { loggedIn: false, challenge: true, state };
  }
  const risk = matchRisk(text);
  if (risk) return { loggedIn: false, risk, state };
  const info = await readProfile(page, ctx);
  return { loggedIn: true, state, profile: summarizeProfile(state, info) };
}

async function holdChallenge(page, ctx, options, holdState) {
  if (options.headless || options.verifySeconds <= 0) return { cleared: false, reason: 'manual_hold_disabled' };
  if (!holdState.started) holdState.started = Date.now();
  if (!holdState.holdEnd) holdState.holdEnd = Date.now() + options.verifySeconds * 1000;
  if (!holdState.prompted) {
    holdState.prompted = true;
    holdState.lastNotice = 0;
    log(ctx, 'warn', `检测到 Facebook 验证/挑战，保持 Chrome 窗口在前台等待人工验证（最多 ${options.verifySeconds}s）；请用 system.remote_ui observe/act 完成验证`);
    try { await page.bringToFront(); } catch { /* ignore */ }
  }
  while (true) {
    const state = await readPage(page, ctx);
    const text = `${state.alertText}\n${state.bodyText}`;
    if (!state.captchaDom && !matchChallenge(text)) {
      await waitMs(ctx, 600);
      return { cleared: true };
    }
    const now = Date.now();
    if (now >= holdState.holdEnd) return { cleared: false, reason: 'manual_verification_timeout' };
    if (now - holdState.lastNotice >= CHALLENGE_NOTICE_INTERVAL_MS) {
      holdState.lastNotice = now;
      log(ctx, 'info', `等待人工完成 Facebook 验证（剩余 ${Math.ceil((holdState.holdEnd - now) / 1000)}s）...`);
    }
    await waitMs(ctx, 900);
  }
}

async function fillLogin(page, ctx, deadline, email, password) {
  const emailInput = page.locator('input[name="email"], input#email').first();
  await ctx.sdk.abortable(emailInput.waitFor({ state: 'visible', timeout: timeoutFor(deadline, 20000) }), ctx.signal);
  await ctx.sdk.abortable(emailInput.fill(email, { timeout: 15000 }), ctx.signal);
  const passInput = page.locator('input[name="pass"], input#pass').first();
  await ctx.sdk.abortable(passInput.fill(password, { timeout: 15000 }), ctx.signal);

  const candidates = [
    page.getByRole('button', { name: /^(登录|Log in)$/ }),
    page.locator('button[name="login"]'),
    page.locator('button[type="submit"], input[type="submit"]'),
  ];
  let clicked = false;
  for (const loc of candidates) {
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 4); i += 1) {
      const item = loc.nth(i);
      if (!(await item.isVisible().catch(() => false))) continue;
      await ctx.sdk.abortable(item.click({ timeout: 10000 }), ctx.signal);
      clicked = true;
      break;
    }
    if (clicked) break;
  }
  if (!clicked) throw new ctx.sdk.SkillError('login_failed', '未找到登录按钮');
}

async function loginFlow(page, ctx, options, deadline, result) {
  let creds = null;
  if (options.email && options.password) {
    creds = { username: options.email, password: options.password, source: 'task_param' };
  } else {
    const stored = loadStoredCredentials(options.email);
    if (stored) {
      creds = {
        username: options.email || stored.username,
        password: options.password || stored.password,
        source: options.password ? 'task_param' : stored.source,
      };
    }
  }
  if (!creds || !creds.password) {
    throw new ctx.sdk.SkillError('missing_credentials', '缺少 Facebook 登录凭据：请传入 email/password，或在终端 ~/.ops/secrets/sites.json 写入 facebook 条目');
  }

  progress(ctx, 30, '打开 Facebook 登录页');
  await navigate(page, FB_LOGIN_URL, ctx, deadline, 'Facebook 登录页');
  await waitMs(ctx, 1500);
  let state = await readPage(page, ctx);
  if (state.captchaDom || matchChallenge(`${state.alertText}\n${state.bodyText}`)) {
    const holdState = {};
    const held = await holdChallenge(page, ctx, options, holdState);
    if (!held.cleared) {
      result.status = 'need_human';
      result.errorCode = 'need_human';
      result.message = '登录页出现验证挑战且等待人工超时';
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
      return result;
    }
  }

  progress(ctx, 45, '填写账号密码并提交');
  try {
    await fillLogin(page, ctx, deadline, creds.username, creds.password);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.name === 'SkillError') throw error;
    throw new ctx.sdk.SkillError('login_failed', `填写登录表单失败：${error?.message ?? error}`);
  }

  const end = Math.min(deadline, Date.now() + SUBMIT_WAIT_MS);
  const challengeHold = {};
  let last = null;
  while (Date.now() < end) {
    await waitMs(ctx, 1000);
    state = await readPage(page, ctx);
    last = state;
    const text = `${state.alertText}\n${state.bodyText}`;

    if (state.captchaDom || matchChallenge(text)) {
      const held = await holdChallenge(page, ctx, options, challengeHold);
      if (!held.cleared) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = '提交登录后出现验证挑战且等待人工超时';
        result.url = state.url;
        result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
        return result;
      }
      continue;
    }
    if (isTwoStepPath(state.url)) {
      result.status = 'need_human';
      result.errorCode = 'need_human';
      result.message = `登录进入两步验证/检查点页面（${state.url}），需人工完成`;
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'two-step.png', ctx);
      return result;
    }
    if (matchLoginError(text)) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = '邮箱或密码错误（Facebook 返回登录失败提示）';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
      return result;
    }
    const risk = matchRisk(text);
    if (risk) {
      result.status = 'need_human';
      result.errorCode = 'need_human';
      result.message = 'Facebook 风控提示，需人工处理';
      result.url = state.url;
      return result;
    }
    if (!isAuthPath(state.url)) {
      // 离开登录页，打开 /me 复核身份。
      await waitMs(ctx, 1500);
      const checked = await checkSession(page, ctx, deadline);
      if (checked.loggedIn) {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.profile = checked.profile;
        result.url = checked.state?.url || page.url();
        result.message = '登录成功并已通过 /me 复核';
        result.screenshotPath = await screenshot(page, options.artifactDir, 'logged-in.png', ctx);
        return result;
      }
      if (checked.challenge) {
        const held = await holdChallenge(page, ctx, options, challengeHold);
        if (!held.cleared) {
          result.status = 'need_human';
          result.errorCode = 'need_human';
          result.message = '/me 复核时出现验证挑战且等待人工超时';
          result.url = checked.state?.url || page.url();
          return result;
        }
        continue;
      }
    }
  }

  result.status = 'login_failed';
  result.errorCode = 'login_failed';
  result.message = `登录提交后 ${Math.round(SUBMIT_WAIT_MS / 1000)} 秒内未确认登录成功（当前 ${last?.url || page.url()}）`;
  result.url = last?.url || page.url();
  result.screenshotPath = await screenshot(page, options.artifactDir, 'login-timeout.png', ctx);
  return result;
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const outerBudget = Number(ctx.timeoutMs) > 0 ? Number(ctx.timeoutMs) : options.timeoutMs;
  options.timeoutMs = Math.max(1000, Math.min(options.timeoutMs, outerBudget) - DEADLINE_RESERVE_MS);
  const deadline = Date.now() + options.timeoutMs;

  try {
    await fs.mkdir(options.artifactDir, { recursive: true });
  } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `failed to prepare artifactDir: ${error?.message ?? error}`);
  }

  const profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    progress(ctx, 5, 'launching browser');
    log(ctx, 'info', `facebook.account_login action=${options.action} accountRef=${options.accountRef} headless=${options.headless}`);
    const launchPromise = sdk.launchChrome({ profileDir, headless: options.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });
    try {
      handle = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);

    const result = {
      action: options.action,
      accountRef: options.accountRef,
      status: 'error',
      loggedIn: false,
      profile: null,
      url: null,
      errorCode: null,
      message: null,
      screenshotPath: null,
      checkedAt: new Date().toISOString(),
    };

    if (options.action === 'logout') {
      progress(ctx, 20, '清除 Facebook 会话');
      await sdk.abortable(page.context().clearCookies(), signal).catch(() => null);
      await navigate(page, FB_LOGIN_URL, ctx, deadline, 'Facebook 登录页');
      await waitMs(ctx, 1500);
      result.status = 'logged_out';
      result.loggedIn = false;
      result.url = page.url();
      result.message = '已清除该 profile 的 Facebook 会话并回到登录页';
      return result;
    }

    if (options.action === 'check') {
      const checked = await checkSession(page, ctx, deadline);
      result.url = checked.state?.url || page.url();
      if (checked.loggedIn) {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.profile = checked.profile;
        result.message = '已登录 Facebook';
      } else if (checked.challenge) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = 'Facebook 出现验证挑战，需人工处理';
        result.screenshotPath = await screenshot(page, options.artifactDir, 'check-challenge.png', ctx);
      } else if (checked.risk) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = 'Facebook 风控/检查点提示，需人工处理';
      } else {
        result.status = 'logged_out';
        result.loggedIn = false;
        result.message = '未登录 Facebook';
      }
      return result;
    }

    // action=login
    const before = await checkSession(page, ctx, deadline);
    if (before.loggedIn && !options.force) {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.profile = before.profile;
      result.url = before.state?.url || page.url();
      result.message = 'profile 已登录；如需切换账号请传 force=true 或先执行 action=logout';
      return result;
    }
    if (before.loggedIn && options.force) {
      log(ctx, 'info', '已登录且 force=true，清除本地会话后重新登录');
      await sdk.abortable(page.context().clearCookies(), signal).catch(() => null);
      await waitMs(ctx, 800);
    }
    return await loginFlow(page, ctx, options, deadline, result);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw toSkillError(error, sdk);
  } finally {
    try {
      await handle?.close?.();
    } catch { /* ignore */ }
  }
}
