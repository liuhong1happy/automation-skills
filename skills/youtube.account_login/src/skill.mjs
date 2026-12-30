// skill: youtube.account_login@0.1.0
//
// YouTube（Google 账号）登录/登出/登录态检查（用终端持久 Chrome profile，默认 youtube-main）。
//   - check：只读打开 https://www.youtube.com/，返回是否已登录；顺带尝试从 studio.youtube.com
//     提取频道名/频道 ID（取不到不报错，hasChannel: null）；
//   - login：打开 Google ServiceLogin 填写邮箱 → 下一步 → 密码 → 提交；已登录默认直接返回，
//     force=true 先清本地会话再登录；
//   - logout：清掉该 profile 的 Google/YouTube cookie 并确认回到未登录；
//   - 遇到两步验证/passkey/身份验证/安全验证/reCAPTCHA/Turnstile/账号选择等挑战一律
//     need_human，不自动绕过验证码；有头模式可保持窗口等待人工或 system.remote_ui 完成
//     验证（verifySeconds），或 leaveOpen + cdp_shot/cdp_act 协作。
//   - 密码只在内存中使用，不写日志、不返回结果。

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  InputError,
  classifyYoutubeSession,
  extractAccountName,
  extractChannelName,
  findChannelIdInLinks,
  isGoogleAuthUrl,
  isGoogleChallengeUrl,
  isYoutubeUrl,
  matchChallenge,
  matchLoginError,
  matchRisk,
  normalizeParams,
  parseChannelIdFromUrl,
} from './params.mjs';

export const id = 'youtube.account_login';
export const version = '0.1.0';

const YT_HOME_URL = 'https://www.youtube.com/';
const YT_LOGIN_URL = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/';
const YT_STUDIO_URL = 'https://studio.youtube.com/';
const NAV_TIMEOUT_MAX = 45000;
const DEADLINE_RESERVE_MS = 15000;
const SUBMIT_WAIT_MS = 30000;
const EMAIL_STEP_WAIT_MS = 20000;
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
      // 清 cookie / 重定向时偶发 ERR_ABORTED；页面通常已经跳到目标、YouTube 或 Google 登录页。
      if (/ERR_ABORTED/i.test(message) && attempt === 0) {
        await waitMs(ctx, 800);
        try {
          const current = new URL(page.url());
          if (/(^|\.)(?:youtube|google)\.com$/i.test(current.hostname)) return;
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
        const avatarEl = document.querySelector(
          'ytd-masthead #avatar-btn, button#avatar-btn, ytd-topbar-menu-button-renderer #avatar-btn, #avatar-btn',
        );
        const avatarImg = document.querySelector(
          'ytd-masthead #avatar-btn img, button#avatar-btn img, ytd-topbar-menu-button-renderer #avatar-btn img',
        );
        const hasAvatar = Boolean((avatarEl && visible(avatarEl)) || (avatarImg && visible(avatarImg)));
        const avatarLabel = [
          avatarEl?.getAttribute('aria-label'),
          avatarEl?.getAttribute('title'),
          avatarImg?.getAttribute('alt'),
        ].filter(Boolean).join(' | ');
        const hasSignInButton = [...document.querySelectorAll(
          'a[href*="accounts.google.com/ServiceLogin"], ytd-button-renderer a[href*="ServiceLogin"], a[href*="accounts.youtube.com/ServiceLogin"]',
        )].some(visible);
        const hasEmailInput = [...document.querySelectorAll(
          'input[type="email"], input[name="identifier"], input#identifierId',
        )].some(visible);
        const hasPasswordInput = [...document.querySelectorAll(
          'input[type="password"], input[name="Passwd"]',
        )].some(visible);
        return {
          url: location.href,
          title: document.title || '',
          alertText: alerts,
          bodyText: clean(document.body?.innerText || '').slice(0, 8000),
          hasEmailInput,
          hasPasswordInput,
          hasAvatar,
          hasSignInButton,
          hasAccountMenu: hasAvatar,
          avatarLabel,
          captchaDom,
        };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return {
      url: page.url(),
      title: '',
      alertText: '',
      bodyText: '',
      hasEmailInput: false,
      hasPasswordInput: false,
      hasAvatar: false,
      hasSignInButton: false,
      hasAccountMenu: false,
      avatarLabel: '',
      captchaDom: false,
    };
  }
}

async function readProfile(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const h1 = [...document.querySelectorAll('h1')].map((el) => clean(el.innerText)).find(Boolean) || '';
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
        const avatarEl = document.querySelector(
          'ytd-masthead #avatar-btn, button#avatar-btn, ytd-topbar-menu-button-renderer #avatar-btn, #avatar-btn',
        );
        const avatarImg = document.querySelector(
          'ytd-masthead #avatar-btn img, button#avatar-btn img, ytd-topbar-menu-button-renderer #avatar-btn img',
        );
        const avatarLabel = [
          avatarEl?.getAttribute('aria-label'),
          avatarEl?.getAttribute('title'),
          avatarImg?.getAttribute('alt'),
        ].filter(Boolean).join(' | ');
        return { h1, ogTitle, title: document.title || '', avatarLabel };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { h1: '', ogTitle: '', title: '', avatarLabel: '' };
  }
}

async function readCookies(page, ctx) {
  let cookies = [];
  try {
    cookies = await ctx.sdk.abortable(
      page.context().cookies([
        'https://www.youtube.com/',
        'https://accounts.google.com/',
        'https://www.google.com/',
      ]),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    cookies = [];
  }
  const names = new Set((cookies || []).map((c) => c.name));
  return { hasSid: names.has('SID'), hasSapisid: names.has('SAPISID'), count: names.size };
}

async function readStudio(page, ctx) {
  try {
    return await ctx.sdk.abortable(
      page.evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const candidates = [];
        const selectors = [
          '#channel-name',
          'ytcp-entity-name',
          'ytcp-channel-name',
          '#entity-name',
          'ytcp-header #channel-name',
          '.channel-name',
          'h1',
        ];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const t = clean(el.innerText || el.textContent);
            if (t) candidates.push(t);
          }
        }
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
        const links = [...document.querySelectorAll('a[href*="/channel/UC"]')]
          .map((a) => a.getAttribute('href') || '')
          .slice(0, 40);
        return { url: location.href, candidates: candidates.slice(0, 40), ogTitle, title: document.title || '', links };
      }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return null;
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
    const keys = ['youtube', 'youtube-main', 'google'];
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
  return {
    profileName: extractAccountName(info),
    profileUrl: state.url,
    profileId: null,
    url: state.url,
    title: state.title,
  };
}

async function checkSession(page, ctx, deadline) {
  progress(ctx, 15, '检查 YouTube 登录状态');
  await navigate(page, YT_HOME_URL, ctx, deadline, 'YouTube 首页');
  await waitMs(ctx, 2500);
  const state = await readPage(page, ctx);
  const cookies = await readCookies(page, ctx);
  const verdict = classifyYoutubeSession({
    onGoogleAuth: isGoogleAuthUrl(state.url),
    hasAvatar: state.hasAvatar,
    hasAccountMenu: state.hasAccountMenu,
    hasSignInButton: state.hasSignInButton,
    hasSid: cookies.hasSid,
    hasSapisid: cookies.hasSapisid,
  });
  const text = `${state.alertText}\n${state.bodyText}`;
  const challenge = state.captchaDom || Boolean(matchChallenge(text)) || isGoogleChallengeUrl(state.url);
  if (verdict === 'logged_in') {
    const info = await readProfile(page, ctx);
    return { loggedIn: true, state, profile: summarizeProfile(state, info) };
  }
  if (challenge) return { loggedIn: false, challenge: true, state };
  return { loggedIn: false, state };
}

async function enrichChannel(page, ctx, deadline) {
  try {
    await navigate(page, YT_STUDIO_URL, ctx, deadline, 'YouTube Studio');
    await waitMs(ctx, 2500);
    const studio = await readStudio(page, ctx);
    if (!studio) return { channel: null, hasChannel: null };
    if (isGoogleAuthUrl(studio.url) || isGoogleChallengeUrl(studio.url)) {
      return { channel: null, hasChannel: null };
    }
    const channelId = parseChannelIdFromUrl(studio.url) || findChannelIdInLinks(studio.links || []);
    const channelName = extractChannelName({
      candidates: studio.candidates || [],
      ogTitle: studio.ogTitle || '',
      title: studio.title || '',
    });
    if (!channelId && !channelName) return { channel: null, hasChannel: null };
    return {
      channel: { channelName: channelName || null, channelId: channelId || null },
      hasChannel: true,
    };
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'info', `提取 YouTube Studio 频道信息失败（忽略）：${error?.message ?? error}`);
    return { channel: null, hasChannel: null };
  }
}

async function applyChannelInfo(page, ctx, deadline, result, checked) {
  const enriched = await enrichChannel(page, ctx, deadline);
  const channel = enriched.channel;
  const profile = checked.profile || {};
  result.profile = {
    ...profile,
    profileName: channel?.channelName || profile.profileName || null,
    profileId: channel?.channelId || profile.profileId || null,
  };
  result.channel = channel;
  result.hasChannel = enriched.hasChannel;
}

async function holdChallenge(page, ctx, options, holdState) {
  if (options.headless || options.verifySeconds <= 0) return { cleared: false, reason: 'manual_hold_disabled' };
  if (!holdState.started) holdState.started = Date.now();
  if (!holdState.holdEnd) holdState.holdEnd = Date.now() + options.verifySeconds * 1000;
  if (!holdState.prompted) {
    holdState.prompted = true;
    holdState.lastNotice = 0;
    log(ctx, 'warn', `检测到 Google 验证/挑战，保持 Chrome 窗口在前台等待人工验证（最多 ${options.verifySeconds}s）；请用 system.remote_ui observe/act 完成验证`);
    try { await page.bringToFront(); } catch { /* ignore */ }
  }
  while (true) {
    const state = await readPage(page, ctx);
    const text = `${state.alertText}\n${state.bodyText}`;
    const stillChallenge = state.captchaDom
      || Boolean(matchChallenge(text))
      || isGoogleChallengeUrl(state.url);
    if (!stillChallenge) {
      await waitMs(ctx, 600);
      return { cleared: true };
    }
    const now = Date.now();
    if (now >= holdState.holdEnd) return { cleared: false, reason: 'manual_verification_timeout' };
    if (now - holdState.lastNotice >= CHALLENGE_NOTICE_INTERVAL_MS) {
      holdState.lastNotice = now;
      log(ctx, 'info', `等待人工完成 Google 验证（剩余 ${Math.ceil((holdState.holdEnd - now) / 1000)}s）...`);
    }
    await waitMs(ctx, 900);
  }
}

async function clickNext(page, ctx, selectors, names) {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    await ctx.sdk.abortable(loc.click({ timeout: 10000 }), ctx.signal);
    return true;
  }
  for (const name of names) {
    const loc = page.getByRole('button', { name }).first();
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) continue;
    await ctx.sdk.abortable(loc.click({ timeout: 10000 }), ctx.signal);
    return true;
  }
  return false;
}

async function fillEmailStep(page, ctx, deadline, email) {
  const emailInput = page.locator('input[type="email"], input[name="identifier"], input#identifierId').first();
  await ctx.sdk.abortable(emailInput.waitFor({ state: 'visible', timeout: timeoutFor(deadline, 20000) }), ctx.signal);
  await ctx.sdk.abortable(emailInput.fill(email, { timeout: 15000 }), ctx.signal);
  const clicked = await clickNext(
    page,
    ctx,
    ['#identifierNext', 'button[type="submit"]'],
    [/^(下一步|Next)$/],
  );
  if (!clicked) {
    await ctx.sdk.abortable(emailInput.press('Enter'), ctx.signal).catch(() => null);
  }
}

async function fillPasswordStep(page, ctx, deadline, password) {
  const passInput = page.locator('input[type="password"], input[name="Passwd"]').first();
  await ctx.sdk.abortable(passInput.waitFor({ state: 'visible', timeout: timeoutFor(deadline, 15000) }), ctx.signal);
  await ctx.sdk.abortable(passInput.fill(password, { timeout: 15000 }), ctx.signal);
  const clicked = await clickNext(
    page,
    ctx,
    ['#passwordNext', 'button[type="submit"]'],
    [/^(下一步|Next)$/],
  );
  if (!clicked) throw new ctx.sdk.SkillError('login_failed', '未找到密码步骤的提交按钮');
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
    throw new ctx.sdk.SkillError('missing_credentials', '缺少 YouTube/Google 登录凭据：请传入 email/password，或在终端 ~/.ops/secrets/sites.json 写入 youtube / youtube-main / google 条目');
  }

  progress(ctx, 30, '打开 Google 登录页');
  await navigate(page, YT_LOGIN_URL, ctx, deadline, 'Google 登录页');
  await waitMs(ctx, 1500);
  let state = await readPage(page, ctx);
  if (state.captchaDom || matchChallenge(`${state.alertText}\n${state.bodyText}`)) {
    const holdState = {};
    const held = await holdChallenge(page, ctx, options, holdState);
    if (!held.cleared) {
      result.status = 'need_human';
      result.errorCode = 'need_human';
      result.message = '登录页出现 Google 验证挑战且等待人工超时';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
      return result;
    }
  }

  progress(ctx, 45, '填写 Google 账号邮箱并继续');
  try {
    await fillEmailStep(page, ctx, deadline, creds.username);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.name === 'SkillError') throw error;
    throw new ctx.sdk.SkillError('login_failed', `填写 Google 账号失败：${error?.message ?? error}`);
  }

  // 邮箱步骤之后：可能进入密码页，可能先出现挑战（passkey/账号选择/2FA），也可能提示账号不存在。
  const emailEnd = Math.min(deadline, Date.now() + EMAIL_STEP_WAIT_MS);
  const challengeHold = {};
  let sawPassword = false;
  while (Date.now() < emailEnd) {
    await waitMs(ctx, 800);
    state = await readPage(page, ctx);
    const text = `${state.alertText}\n${state.bodyText}`;
    if (state.hasPasswordInput) {
      sawPassword = true;
      break;
    }
    if (isGoogleChallengeUrl(state.url) || state.captchaDom || matchChallenge(text)) {
      const held = await holdChallenge(page, ctx, options, challengeHold);
      if (!held.cleared) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = '邮箱步骤后出现 Google 验证挑战且等待人工超时';
        result.url = state.url;
        result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
        return result;
      }
      continue;
    }
    if (matchLoginError(text)) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = 'Google 账号不存在或无效（未进入密码步骤）';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
      return result;
    }
    const risk = matchRisk(text);
    if (risk) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = 'Google 账号异常/停用提示，无法继续登录';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
      return result;
    }
    if (isYoutubeUrl(state.url) && !isGoogleAuthUrl(state.url)) {
      await waitMs(ctx, 1000);
      const checked = await checkSession(page, ctx, deadline);
      if (checked.loggedIn) {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.url = checked.state?.url || page.url();
        await applyChannelInfo(page, ctx, deadline, result, checked);
        result.message = '登录成功并已通过 YouTube 首页复核';
        result.screenshotPath = await screenshot(page, options.artifactDir, 'logged-in.png', ctx);
        return result;
      }
    }
  }
  if (!sawPassword) {
    state = await readPage(page, ctx);
    const text = `${state.alertText}\n${state.bodyText}`;
    if (matchLoginError(text)) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = 'Google 账号不存在或无效（未进入密码步骤）';
    } else {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = `提交邮箱后未出现密码输入框（当前 ${state.url}）`;
    }
    result.url = state.url;
    result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
    return result;
  }

  progress(ctx, 60, '填写密码并提交');
  try {
    await fillPasswordStep(page, ctx, deadline, creds.password);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.name === 'SkillError') throw error;
    throw new ctx.sdk.SkillError('login_failed', `填写密码失败：${error?.message ?? error}`);
  }

  const end = Math.min(deadline, Date.now() + SUBMIT_WAIT_MS);
  let last = null;
  while (Date.now() < end) {
    await waitMs(ctx, 1000);
    state = await readPage(page, ctx);
    last = state;
    const text = `${state.alertText}\n${state.bodyText}`;

    if (isGoogleChallengeUrl(state.url) || state.captchaDom || matchChallenge(text)) {
      const held = await holdChallenge(page, ctx, options, challengeHold);
      if (!held.cleared) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = `Google 验证挑战需人工完成（当前 ${state.url}）`;
        result.url = state.url;
        result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
        return result;
      }
      continue;
    }
    if (matchLoginError(text)) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = '邮箱或密码错误（Google 返回登录失败提示）';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
      return result;
    }
    const risk = matchRisk(text);
    if (risk) {
      result.status = 'login_failed';
      result.errorCode = 'login_failed';
      result.message = 'Google 账号异常/停用提示，无法继续登录';
      result.url = state.url;
      result.screenshotPath = await screenshot(page, options.artifactDir, 'login-failed.png', ctx);
      return result;
    }
    if (isYoutubeUrl(state.url)) {
      await waitMs(ctx, 1200);
      const checked = await checkSession(page, ctx, deadline);
      if (checked.loggedIn) {
        result.status = 'logged_in';
        result.loggedIn = true;
        result.url = checked.state?.url || page.url();
        await applyChannelInfo(page, ctx, deadline, result, checked);
        result.message = '登录成功并已通过 YouTube 首页复核';
        result.screenshotPath = await screenshot(page, options.artifactDir, 'logged-in.png', ctx);
        return result;
      }
      if (checked.challenge) {
        const held = await holdChallenge(page, ctx, options, challengeHold);
        if (!held.cleared) {
          result.status = 'need_human';
          result.errorCode = 'need_human';
          result.message = 'YouTube 首页复核时出现验证挑战且等待人工超时';
          result.url = checked.state?.url || page.url();
          result.screenshotPath = await screenshot(page, options.artifactDir, 'login-challenge.png', ctx);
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


// ---------------------------------------------------------------------------
// CDP attach helpers: 用于 leaveOpen=true 留下的 Chrome（无需屏幕录制权限）
// ---------------------------------------------------------------------------

function discoverChromeForProfile(profileDir) {
  const ps = spawnSync('/bin/ps', ['ax', '-o', 'pid=,command='], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (ps.status !== 0 || !ps.stdout) return null;
  const needle = `--user-data-dir=${profileDir}`;
  for (const line of ps.stdout.split('\n')) {
    if (!line.includes(needle) || line.includes(' --type=')) continue;
    const m = line.match(/--remote-debugging-port=(\d+)/);
    if (!m) continue;
    const pidMatch = line.trim().match(/^(\d+)/);
    return { port: Number(m[1]), pid: pidMatch ? Number(pidMatch[1]) : null };
  }
  return null;
}

async function fetchCdpTabs(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
  return await res.json();
}

async function openCdp(wsUrl, timeoutMs = 8000) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket error')); }, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
    if (msg?.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });
  ws.addEventListener('close', () => {
    for (const [id, p] of pending) { pending.delete(id); p.reject(new Error('CDP closed')); }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    try { ws.send(JSON.stringify({ id, method, params })); } catch (error) { pending.delete(id); reject(error); return; }
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); } }, 15000);
  });
  return { ws, send, close: () => { try { ws.close(); } catch { /* ignore */ } } };
}

function jpegPngSize(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (i + 4 > buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

async function cdpAttach(options, ctx) {
  const profileDir = options.profileDir ?? ctx.sdk.ensureProfileDir(options.accountRef);
  const found = discoverChromeForProfile(profileDir);
  if (!found) {
    throw new ctx.sdk.SkillError('browser_not_running', `profile ${options.accountRef} 没有正在运行的 Chrome；请先用 action=login leaveOpen=true 打开并保留窗口`);
  }
  let tabs;
  try { tabs = await fetchCdpTabs(found.port); } catch (error) {
    throw new ctx.sdk.SkillError('browser_not_running', `无法连接 Chrome CDP 端口 ${found.port}：${error?.message ?? error}`);
  }
  const pages = tabs.filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl);
  const tab = pages.find((t) => /(youtube|google)\.com/i.test(t.url || '')) || pages[0];
  if (!tab) throw new ctx.sdk.SkillError('browser_not_running', 'Chrome 中没有可操作的页面');
  const cdp = await openCdp(tab.webSocketDebuggerUrl);
  return { found, cdp, tab };
}

async function cdpEvaluate(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  return res?.result?.value;
}

async function cdpShot(cdp) {
  const metaRaw = await cdpEvaluate(cdp, 'JSON.stringify({url:location.href,title:document.title,innerWidth:window.innerWidth,innerHeight:window.innerHeight,dpr:window.devicePixelRatio||1})');
  let meta = {};
  try { meta = JSON.parse(metaRaw || '{}'); } catch { /* ignore */ }
  const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 55, captureBeyondViewport: false });
  const base64 = shot?.data || '';
  const buf = Buffer.from(base64, 'base64');
  const dims = jpegPngSize(buf) || { width: meta.innerWidth || 0, height: meta.innerHeight || 0 };
  return {
    meta,
    base64,
    width: dims.width,
    height: dims.height,
    mimeType: 'image/jpeg',
  };
}

function parseCdpCommands(commands) {
  return commands.map((raw, index) => {
    const parts = raw.trim().split(/\s+/);
    const op = parts[0].toLowerCase();
    if (op === 'click') {
      if (parts.length < 3) throw new Error(`commands[${index}]: click needs x y`);
      const x = Number(parts[1]); const y = Number(parts[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`commands[${index}]: invalid click coords`);
      const count = parts[3] ? Number(parts[3]) : 1;
      if (!Number.isInteger(count) || count < 1 || count > 3) throw new Error(`commands[${index}]: invalid click count`);
      return { op: 'click', x, y, count };
    }
    if (op === 'move') {
      if (parts.length < 3) throw new Error(`commands[${index}]: move needs x y`);
      const x = Number(parts[1]); const y = Number(parts[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`commands[${index}]: invalid move coords`);
      return { op: 'move', x, y };
    }
    if (op === 'wait') {
      const ms = Number(parts[1]);
      if (!Number.isFinite(ms) || ms < 0 || ms > 10000) throw new Error(`commands[${index}]: wait ms must be 0-10000`);
      return { op: 'wait', ms };
    }
    if (op === 'type') {
      const text = raw.slice(raw.indexOf(' ') + 1);
      if (!text) throw new Error(`commands[${index}]: type needs text`);
      return { op: 'type', text };
    }
    if (op === 'key') {
      if (parts.length < 2) throw new Error(`commands[${index}]: key needs value`);
      return { op: 'key', key: parts[1].toLowerCase() };
    }
    if (op === 'scroll') {
      const dx = Number(parts[1]); const dy = Number(parts[2]);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw new Error(`commands[${index}]: scroll needs dx dy`);
      return { op: 'scroll', dx, dy };
    }
    throw new Error(`commands[${index}]: unsupported command ${op}`);
  });
}

const KEY_DEFS = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

async function executeCdpCommands(cdp, parsed, scale) {
  const centerX = Math.round((scale.cssWidth || scale.width) / 2);
  const centerY = Math.round((scale.cssHeight || scale.height) / 2);
  const toCss = (v, imgDim, cssDim) => (imgDim > 0 && cssDim > 0 ? v * cssDim / imgDim : v);
  for (const cmd of parsed) {
    if (cmd.op === 'click' || cmd.op === 'move') {
      const x = toCss(cmd.x, scale.width, scale.cssWidth);
      const y = toCss(cmd.y, scale.height, scale.cssHeight);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      if (cmd.op === 'click') {
        for (let c = 1; c <= (cmd.count || 1); c += 1) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: c });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: c });
        }
      }
    } else if (cmd.op === 'wait') {
      await new Promise((r) => setTimeout(r, cmd.ms));
    } else if (cmd.op === 'type') {
      await cdp.send('Input.insertText', { text: cmd.text });
    } else if (cmd.op === 'key') {
      const def = KEY_DEFS[cmd.key];
      if (!def) throw new Error(`unsupported key: ${cmd.key}`);
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk, text: def.text,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk,
      });
    } else if (cmd.op === 'scroll') {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: centerX, y: centerY, deltaX: cmd.dx, deltaY: cmd.dy });
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}


function freeTcpPort(start = 9560, end = 9620) {
  return new Promise((resolve) => {
    let port = start;
    const tryNext = () => {
      if (port >= end) { resolve(start); return; }
      const srv = net.createServer();
      srv.once('error', () => { port += 1; tryNext(); });
      srv.once('listening', () => {
        const p = port;
        srv.close(() => resolve(p));
      });
      srv.listen(port, '127.0.0.1');
    };
    tryNext();
  });
}

/**
 * 启动一个脱离 sidecar 进程组的 Chrome：helper 作为父进程常驻，避免 runner 的
 * 孤儿清理（只杀 ppid==1 的 Chrome）和任务结束时对 sidecar 进程组的清理。
 */
async function spawnPersistentChrome(profileDir, url, ctx) {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const port = await freeTcpPort();
  const helperPath = path.join(os.tmpdir(), `ops-youtube-chrome-keeper-${process.getuid?.() ?? 0}.cjs`);
  const logPath = path.join(os.tmpdir(), 'ops-youtube-chrome-keeper.log');
  const source = `const { spawn } = require('node:child_process');
const [chrome, profileDir, port, url] = process.argv.slice(2);
const args = [
  '--remote-debugging-port=' + port,
  '--user-data-dir=' + profileDir,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate',
  '--disable-save-password-bubble',
  '--password-store=basic',
  '--window-size=1400,900',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  url || 'about:blank',
];
const fs = require('node:fs');
const logFd = fs.openSync(${JSON.stringify(logPath)}, 'a');
const child = spawn(chrome, args, { stdio: ['ignore', logFd, logFd] });
child.on('error', (e) => { fs.writeSync(logFd, 'spawn error: ' + (e && e.stack || e) + '\\n'); process.exit(1); });
child.on('exit', (code, sig) => { try { fs.writeSync(logFd, 'chrome exit code=' + code + ' sig=' + sig + '\\n'); } catch {} process.exit(0); });
setInterval(() => {}, 1 << 30);
`;
  fsSync.writeFileSync(helperPath, source, { mode: 0o600 });
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { await fs.rm(path.join(profileDir, name), { force: true }); } catch { /* ignore */ }
  }
  const child = spawn(process.execPath, [helperPath, chrome, profileDir, String(port), url || 'about:blank'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  await new Promise((resolve) => { try { fsSync.appendFileSync(logPath, `spawn helper pid=${child.pid} port=${port} profile=${profileDir} urlLen=${(url || '').length}\n`); } catch {} setTimeout(resolve, 1500); });
  log(ctx, 'info', `已启动脱离任务进程组的持久 Chrome（pid ${child.pid}，CDP 端口 ${port}），供 cdp_shot/cdp_act 使用`);
  return { port, helperPid: child.pid };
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
  let keepOpen = false;
  let outcome = null;
  try {
    const result = {
      action: options.action,
      accountRef: options.accountRef,
      status: 'error',
      loggedIn: false,
      profile: null,
      channel: null,
      hasChannel: null,
      url: null,
      errorCode: null,
      message: null,
      screenshotPath: null,
      checkedAt: new Date().toISOString(),
    };

    if (options.action === 'cdp_shot' || options.action === 'cdp_act' || options.action === 'cdp_close') {
      if (options.action === 'cdp_close') {
        const dir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
        const found = discoverChromeForProfile(dir);
        if (found?.pid) { try { process.kill(found.pid, 'SIGTERM'); } catch { /* ignore */ } }
        result.status = 'closed';
        result.message = found?.pid ? `已关闭 profile ${options.accountRef} 的 Chrome（pid ${found.pid}）` : '没有正在运行的 Chrome';
        return result;
      }
      const attached = await cdpAttach(options, ctx);
      const cdp = attached.cdp;
      try {
        if (options.action === 'cdp_act') {
          const pre = await cdpShot(cdp);
          const scale = { width: pre.width, height: pre.height, cssWidth: pre.meta.innerWidth || pre.width, cssHeight: pre.meta.innerHeight || pre.height };
          let parsed;
          try { parsed = parseCdpCommands(options.commands); } catch (error) {
            throw new sdk.SkillError('invalid_params', error.message);
          }
          await executeCdpCommands(cdp, parsed, scale);
          await waitMs(ctx, 400);
        }
        const shot = await cdpShot(cdp);
        result.status = 'ok';
        result.url = shot.meta.url || attached.tab.url || null;
        result.title = shot.meta.title || null;
        result.imageWidth = shot.width;
        result.imageHeight = shot.height;
        result.cssWidth = shot.meta.innerWidth || shot.width;
        result.cssHeight = shot.meta.innerHeight || shot.height;
        result.mimeType = shot.mimeType;
        result.dataUri = `data:${shot.mimeType};base64,${shot.base64}`;
        result.message = options.action === 'cdp_act' ? `已执行 ${options.commands.length} 条 CDP 命令并截图` : '已通过 CDP 截图';
        return result;
      } finally {
        try { cdp.close(); } catch { /* ignore */ }
      }
    }

    progress(ctx, 5, 'launching browser');
    log(ctx, 'info', `youtube.account_login action=${options.action} accountRef=${options.accountRef} headless=${options.headless}`);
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

    if (options.action === 'logout') {
      progress(ctx, 20, '清除 Google/YouTube 会话');
      await sdk.abortable(page.context().clearCookies(), signal).catch(() => null);
      await navigate(page, YT_HOME_URL, ctx, deadline, 'YouTube 首页');
      await waitMs(ctx, 1800);
      const state = await readPage(page, ctx);
      const cookies = await readCookies(page, ctx);
      const verdict = classifyYoutubeSession({
        onGoogleAuth: isGoogleAuthUrl(state.url),
        hasAvatar: state.hasAvatar,
        hasAccountMenu: state.hasAccountMenu,
        hasSignInButton: state.hasSignInButton,
        hasSid: cookies.hasSid,
        hasSapisid: cookies.hasSapisid,
      });
      result.url = state.url || page.url();
      if (verdict === 'logged_out') {
        result.status = 'logged_out';
        result.loggedIn = false;
        result.message = '已清除该 profile 的 Google/YouTube cookie 并确认回到未登录';
      } else {
        result.status = 'error';
        result.errorCode = 'logout_not_confirmed';
        result.loggedIn = true;
        result.message = '已清除 cookie 但仍检测到 YouTube 登录态';
      }
      return result;
    }

    if (options.action === 'check') {
      const checked = await checkSession(page, ctx, deadline);
      result.url = checked.state?.url || page.url();
      if (checked.loggedIn) {
        result.status = 'logged_in';
        result.loggedIn = true;
        await applyChannelInfo(page, ctx, deadline, result, checked);
        result.message = '已登录 YouTube';
      } else if (checked.challenge) {
        result.status = 'need_human';
        result.errorCode = 'need_human';
        result.message = 'YouTube 出现验证挑战，需人工处理';
        result.screenshotPath = await screenshot(page, options.artifactDir, 'check-challenge.png', ctx);
      } else {
        result.status = 'logged_out';
        result.loggedIn = false;
        result.message = '未登录 YouTube';
      }
      return result;
    }

    // action=login
    const before = await checkSession(page, ctx, deadline);
    if (before.loggedIn && !options.force) {
      result.status = 'logged_in';
      result.loggedIn = true;
      result.url = before.state?.url || page.url();
      await applyChannelInfo(page, ctx, deadline, result, before);
      result.message = 'profile 已登录；如需切换账号请传 force=true 或先执行 action=logout';
      return result;
    }
    if (before.loggedIn && options.force) {
      log(ctx, 'info', '已登录且 force=true，清除本地会话后重新登录');
      await sdk.abortable(page.context().clearCookies(), signal).catch(() => null);
      await waitMs(ctx, 800);
    }
    outcome = await loginFlow(page, ctx, options, deadline, result);
    if (options.leaveOpen && outcome.status === 'need_human') {
      const currentUrl = page.url();
      try {
        await handle?.close?.();
      } catch { /* ignore */ }
      handle = null;
      try {
        const spawned = await spawnPersistentChrome(profileDir, currentUrl, ctx);
        outcome.persistentChrome = { port: spawned.port, profileDir };
      } catch (error) {
        outcome.persistentChromeError = String(error?.message ?? error);
        log(ctx, 'warn', `spawn persistent chrome failed: ${error?.message ?? error}`);
      }
    } else if (options.leaveOpen && outcome.status === 'logged_in') {
      keepOpen = false;
    }
    return outcome;
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw toSkillError(error, sdk);
  } finally {
    if (!keepOpen) {
      try {
        await handle?.close?.();
      } catch { /* ignore */ }
    } else {
      log(ctx, 'info', 'leaveOpen=true：保留 Chrome 窗口供后续 cdp_shot/cdp_act 操作');
    }
  }
}
