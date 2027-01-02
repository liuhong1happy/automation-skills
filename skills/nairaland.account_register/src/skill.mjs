// skill: nairaland.account_register@0.1.3
//
// 用邮箱在 Nairaland（nairaland.com）注册账号。流程分两步（可合在一次任务里）：
//   1. submit_email：打开 https://www.nairaland.com/confirm_email → 填邮箱提交 →
//      等待「Please Check Your E-Mail」；Nairaland 会发一封含
//      https://www.nairaland.com/register?email=...&validcode=... 的确认邮件；
//   2. complete：任务参数 confirmUrl 传入该确认链接（或由外部读取邮件后传入）→ 打开
//      注册表单 → 填 username/password（两个密码框）→ 提交 → 复核页面进入登录态。
//   省略 action 时：传了 confirmUrl 走 complete，否则走 submit_email。
//
// Cloudflare：Nairaland 有 Cloudflare 挑战（cf_clearance 与出口 IP 绑定）。每次导航后
// 最多等待 60 秒让挑战自动通过；仍显示挑战则抛 need_human（有头模式可人工点击验证后重跑）。
// dryRun 默认 true：只检查页面/form 是否可达，不提交、不消耗确认链接。
// 口令只在内存中使用，不写日志/不返回结果；确认链接里的 validcode 不写日志/不返回。
//
// 错误码：invalid_params / missing_credentials / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / confirm_link_invalid /
//         username_taken / registration_failed。

import { readFile } from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

import {
  CONFIRM_EMAIL_URL,
  ParamError,
  buildResult,
  isChallengeText,
  isConfirmLinkInvalidText,
  isEmailFormText,
  isEmailSentText,
  isRegisterSuccessText,
  isUsernameTakenText,
  normalizeParams,
  pickSecret,
} from './lib.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

export const id = 'nairaland.account_register';
export const version = '0.1.5';

const CHALLENGE_GRACE_MS = 60000;
const CHALLENGE_SELECTOR =
  '#challenge-running, #challenge-stage, #challenge-form, .cf-browser-verification, #cf-please-wait, iframe[src*="challenges.cloudflare.com"]';
const SUBMIT_CONFIRM_TIMEOUT_MS = 60000;

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度失败不影响主流程。
  }
}

function sleepAbort(ctx, ms) {
  const { sdk, signal } = ctx;
  const wait = new Promise((resolve) => setTimeout(resolve, ms));
  return sdk.abortable ? sdk.abortable(wait, signal) : wait;
}

async function resolvePassword(options) {
  if (options.password) return options.password;
  const secretsPath = path.join(os.homedir(), '.ops', 'secrets', 'sites.json');
  let secrets;
  try {
    secrets = JSON.parse(await readFile(secretsPath, 'utf8'));
  } catch {
    secrets = null;
  }
  return pickSecret(secrets, {
    email: options.email,
    username: options.username,
    accountRef: options.accountRef,
  });
}

async function launchBrowser(ctx, profileDir, headless) {
  const { sdk, signal } = ctx;
  let handle = null;
  const launch = sdk.launchChrome({ profileDir, headless }).then((late) => {
    handle = late;
    if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
    return late;
  });
  try {
    return await sdk.abortable(launch, signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to launch Chrome: ${error?.message ?? error}`,
    );
  }
}

async function bodyText(page) {
  try {
    return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  } catch {
    return '';
  }
}

async function pageTitle(page) {
  try {
    return await page.title();
  } catch {
    return '';
  }
}

async function gotoWithRetry(ctx, page, url, tries = 3) {
  const { sdk, signal } = ctx;
  let lastError = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (signal?.aborted) throw new sdk.AbortError();
    try {
      await sdk.abortable(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }),
        signal,
      );
      return;
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      lastError = error;
      await sleepAbort(ctx, 2000);
    }
  }
  throw new sdk.SkillError(
    'page_load_timeout',
    `打开 ${new URL(url).hostname} 失败：${lastError?.message ?? lastError}`,
  );
}

async function isChallenged(page) {
  const text = await bodyText(page);
  const title = await pageTitle(page);
  if (isChallengeText(text, title)) return true;
  try {
    return (await page.locator(CHALLENGE_SELECTOR).count()) > 0;
  } catch {
    return false;
  }
}

/** 等待 Cloudflare 挑战自动通过，最多 graceMs；通过返回 true，否则 false。 */
async function settleChallenge(ctx, page, deadline, graceMs = CHALLENGE_GRACE_MS) {
  try {
    await settleCloudflareChallenge(ctx, page, {
      deadline: Math.min(deadline, Date.now() + graceMs),
      firstClickMs: 5000,
      clickWaitMs: 10000,
      finalWaitMs: 6000,
      maxClicks: 2,
    });
    return true;
  } catch (error) {
    if (error?.code === 'need_human' || error?.cloudflareChallenge) return false;
    throw error;
  }
}

async function waitUntil(ctx, page, predicate, deadline, intervalMs = 800) {
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await predicate(page)) return true;
    if (Date.now() >= deadline) return false;
    await sleepAbort(ctx, intervalMs);
  }
}

async function saveScreenshot(page, options, name) {
  if (!options.artifactDir) return null;
  try {
    await page.screenshot({ path: path.join(options.artifactDir, name), fullPage: false });
    return name;
  } catch {
    return null;
  }
}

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

function killPersistentChrome(profileDir) {
  const found = discoverChromeForProfile(profileDir);
  if (!found?.pid) return false;
  try { process.kill(found.pid, 'SIGTERM'); } catch { return false; }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try { process.kill(found.pid, 0); } catch { return true; }
    const until = Date.now() + 100;
    while (Date.now() < until) { /* spin */ }
  }
  try { process.kill(found.pid, 'SIGKILL'); } catch { /* ignore */ }
  return true;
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
      srv.listen('127.0.0.1');
    };
    tryNext();
  });
}

async function spawnPersistentChrome(profileDir, url, ctx) {
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const port = await freeTcpPort();
  const uid = process.getuid?.() ?? 0;
  const helperPath = path.join(os.tmpdir(), `ops-nairaland-chrome-keeper-${uid}.cjs`);
  const logPath = path.join(os.tmpdir(), 'ops-nairaland-chrome-keeper.log');
  const source = `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [chrome, profileDir, port, url, logPath] = process.argv.slice(2);
const logFd = fs.openSync(logPath, 'a');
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
const child = spawn(chrome, args, { stdio: ['ignore', logFd, logFd] });
child.on('error', (e) => { try { fs.writeSync(logFd, 'spawn error: ' + (e && e.stack || e) + '\\n'); } catch {} process.exit(1); });
child.on('exit', (code, sig) => { try { fs.writeSync(logFd, 'chrome exit code=' + code + ' sig=' + sig + '\\n'); } catch {} process.exit(0); });
setInterval(() => {}, 1 << 30);
`;
  fsSync.writeFileSync(helperPath, source, { mode: 0o600 });
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try { fsSync.rmSync(path.join(profileDir, name), { force: true }); } catch { /* ignore */ }
  }
  const child = spawn(process.execPath, [helperPath, chrome, profileDir, String(port), url || 'about:blank', logPath], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  await sleepAbort(ctx, 1500);
  log(ctx, 'info', `已保留有头 Chrome 窗口（pid ${child.pid}，CDP 端口 ${port}）供 system.remote_ui 人工验证`);
  return { port, helperPid: child.pid };
}

async function submitEmail(ctx, page, options, deadline) {
  const { sdk } = ctx;
  progress(ctx, 20, '打开 Nairaland 邮箱确认页');
  await gotoWithRetry(ctx, page, CONFIRM_EMAIL_URL);

  const ready = await waitUntil(ctx, page, async (p) => {
    if (await isChallenged(p)) return false;
    const text = await bodyText(p);
    return isEmailFormText(text) || isEmailSentText(text);
  }, Math.min(deadline, Date.now() + CHALLENGE_GRACE_MS + 15000));

  if (!ready) {
    if (await isChallenged(page)) {
      await settleChallenge(ctx, page, deadline, 15000);
      const err = new sdk.SkillError(
        'need_human',
        'Nairaland 邮箱确认页被 Cloudflare 挑战拦住；请在终端有头 Chrome 中人工完成验证后重跑',
      );
      err.challengeTimeout = true;
      err.targetUrl = page.url() || CONFIRM_EMAIL_URL;
      throw err;
    }
    throw new sdk.SkillError('selector_timeout', 'Nairaland 邮箱确认页未出现预期表单');
  }

  let text = await bodyText(page);
  if (isEmailSentText(text)) {
    log(ctx, 'info', '页面已显示 Please Check Your E-Mail，确认邮件此前已发送');
    return { emailSent: true, alreadyPending: true };
  }

  if (options.dryRun) {
    return { dryRun: true };
  }

  progress(ctx, 35, '提交注册邮箱');
  const form = page.locator('form:has(input[name="email"])').first();
  if (!(await form.count())) {
    throw new sdk.SkillError('selector_timeout', '未找到邮箱确认表单');
  }
  const emailInput = form.locator('input[name="email"]').first();
  await emailInput.fill(options.email);
  await sleepAbort(ctx, 400);
  const submit = form.locator('input[type="submit"], button[type="submit"], input[type="button"]').first();
  if (await submit.count()) {
    await submit.click();
  } else {
    await emailInput.press('Enter');
  }

  progress(ctx, 50, '等待确认邮件已发送');
  const end = Math.min(deadline, Date.now() + SUBMIT_CONFIRM_TIMEOUT_MS + 30000);
  for (;;) {
    if (ctx.signal?.aborted) throw new sdk.AbortError();
    const t = await bodyText(page);
    if (isEmailSentText(t)) return { emailSent: true };
    if (await isChallenged(page)) {
      // 提交后的 challenge 往往会在若干秒后自动放行并回到结果页。
      await sleepAbort(ctx, 2000);
    } else {
      await sleepAbort(ctx, 1200);
    }
    if (Date.now() >= end) break;
  }
  await saveScreenshot(page, options, 'nairaland-submit-unconfirmed.png');
  const err = new sdk.SkillError(
    'need_human',
    '提交邮箱后未出现 Please Check Your E-Mail（可能被 Cloudflare 拦截或页面改版），请人工打开确认页检查后重试',
  );
  if (await isChallenged(page)) {
    err.challengeTimeout = true;
    err.targetUrl = page.url() || CONFIRM_EMAIL_URL;
  }
  throw err;
}

async function locateRegisterForm(page) {
  for (const selector of [
    'form:has(input[type="password"])',
    'form:has(input[name="username"])',
    'form:has(input[name="password"])',
  ]) {
    const form = page.locator(selector).first();
    if (await form.count()) return form;
  }
  return null;
}

async function completeRegistration(ctx, page, options, password, deadline) {
  const { sdk } = ctx;
  progress(ctx, 30, '打开注册确认链接');
  await gotoWithRetry(ctx, page, options.confirmUrl);

  const ready = await waitUntil(ctx, page, async (p) => {
    if (await isChallenged(p)) return false;
    const text = await bodyText(p);
    if (isConfirmLinkInvalidText(text)) return true;
    if (await p.locator('input[type="password"]').count()) return true;
    return false;
  }, Math.min(deadline, Date.now() + CHALLENGE_GRACE_MS + 15000));

  if (!ready) {
    if (await isChallenged(page)) {
      await settleChallenge(ctx, page, deadline, 15000);
      const err = new sdk.SkillError(
        'need_human',
        '注册确认链接被 Cloudflare 挑战拦住；请在终端有头 Chrome 中人工完成验证后重跑',
      );
      err.challengeTimeout = true;
      err.targetUrl = page.url() || options.confirmUrl;
      throw err;
    }
    await saveScreenshot(page, options, 'nairaland-register-noform.png');
    throw new sdk.SkillError(
      'selector_timeout',
      '打开确认链接后未出现注册表单（链接可能已过期或页面改版）',
    );
  }
  const textBefore = await bodyText(page);
  if (isConfirmLinkInvalidText(textBefore)) {
    throw new sdk.SkillError('confirm_link_invalid', '确认链接已失效或被使用过，请重新发送确认邮件');
  }
  if (options.dryRun) {
    return { dryRun: true };
  }

  progress(ctx, 55, '填写注册表单');
  const form = await locateRegisterForm(page);
  if (!form) throw new sdk.SkillError('selector_timeout', '未找到注册表单');

  const userInput = form.locator(
    'input[name="username"], input[name="user_name"], input[name="user"], input[name="nickname"], input[type="text"]',
  ).first();
  if (!(await userInput.count())) {
    throw new sdk.SkillError('selector_timeout', '注册表单未找到用户名字段');
  }
  await userInput.fill(options.username);

  const pwInputs = form.locator('input[type="password"]');
  const pwCount = await pwInputs.count();
  if (pwCount === 0) throw new sdk.SkillError('selector_timeout', '注册表单未找到密码字段');
  await pwInputs.nth(0).fill(password);
  if (pwCount > 1) await pwInputs.nth(1).fill(password);
  await sleepAbort(ctx, 500);

  progress(ctx, 72, '提交注册');
  const submit = form.locator(
    'input[type="submit"], button[type="submit"], button:not([type])',
  ).first();
  if (await submit.count()) {
    await submit.click();
  } else {
    await pwInputs.nth(pwCount - 1).press('Enter');
  }

  progress(ctx, 85, '确认注册结果');
  const end = Math.min(deadline, Date.now() + 45000);
  let outcome = 'timeout';
  for (;;) {
    if (ctx.signal?.aborted) throw new sdk.AbortError();
    const text = await bodyText(page);
    const url = page.url();
    if (isUsernameTakenText(text)) {
      outcome = 'username_taken';
      break;
    }
    if (isChallengeText(text, await pageTitle(page))) {
      // 提交后的 challenge 等待自动通过
      await sleepAbort(ctx, 2000);
      if (Date.now() >= end) break;
      continue;
    }
    if (!/\/register/.test(url) || isRegisterSuccessText(text, options.username)) {
      // 离开注册页后：检查是否进入登录态（页头出现 Logout / Welcome 用户名）
      const loggedIn = /Logout|Sign out|Log Out/i.test(text)
        || new RegExp(`Welcome[,\\s:]+${options.username.replace(/[^A-Za-z0-9_]/g, '')}`, 'i').test(text);
      if (loggedIn || isRegisterSuccessText(text, options.username)) {
        outcome = 'registered';
        break;
      }
      if (!/\/register/.test(url) && Date.now() + 5000 < end) {
        await sleepAbort(ctx, 1500);
        continue;
      }
    }
    if (Date.now() >= end) break;
    await sleepAbort(ctx, 1000);
  }

  if (outcome === 'username_taken') {
    throw new sdk.SkillError('username_taken', `用户名 ${options.username} 不可用或已被占用`);
  }
  if (outcome !== 'registered') {
    await saveScreenshot(page, options, 'nairaland-register-unconfirmed.png');
    throw new sdk.SkillError(
      'need_human',
      '提交注册后未确认到登录态（可能 Cloudflare 拦截、用户名冲突或表单校验失败），请人工检查',
    );
  }
  const loggedIn = await verifyLoggedIn(ctx, page, options.username, deadline);
  return { registered: true, loggedIn };
}

async function verifyLoggedIn(ctx, page, username, deadline) {
  const check = async () => {
    const text = await bodyText(page);
    return /Logout|Sign out|Log Out/i.test(text)
      || new RegExp(`Welcome[,\\s:]+${username.replace(/[^A-Za-z0-9_]/g, '')}`, 'i').test(text);
  };
  if (await check()) return true;
  try {
    await gotoWithRetry(ctx, page, 'https://www.nairaland.com/', 2);
    await settleChallenge(ctx, page, deadline, 20000);
    const end = Math.min(deadline, Date.now() + 15000);
    while (Date.now() < end) {
      if (await check()) return true;
      await sleepAbort(ctx, 1000);
    }
  } catch {
    // 验证失败不推翻已成功提交的注册；返回 false 由调用方记录
  }
  return false;
}

async function cdpConnect(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  const list = await res.json();
  const pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page');
  const target = pages.find((t) => /nairaland\.com/.test(t.url || '')) || pages[0];
  if (!target?.webSocketDebuggerUrl) throw new Error(`no page target on CDP port ${port}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 8000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`CDP WebSocket error: ${e?.message ?? 'error'}`)); }, { once: true });
  });
  let seq = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(`CDP ${method} timeout`)), 15000);
    const onMessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      if (msg.error) reject(new Error(msg.error.message || `CDP ${method} failed`));
      else resolve(msg.result || {});
    };
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, send, target };
}

async function captureJpegDataUri(ctx, base64) {
  const buf = Buffer.from(base64, 'base64');
  try {
    const sharp = ctx.sdk.sharp;
    if (sharp) {
      const out = await sharp(buf).resize({ width: 1000, withoutEnlargement: true }).jpeg({ quality: 65 }).toBuffer();
      return `data:image/jpeg;base64,${out.toString('base64')}`;
    }
  } catch { /* fallback raw */ }
  return `data:image/jpeg;base64,${base64}`;
}

async function runCdpAction(ctx, options, profileDir) {
  const found = discoverChromeForProfile(profileDir);
  if (!found?.port) {
    throw new ctx.sdk.SkillError('no_browser', '未找到该 profile 的持久 Chrome 调试端口，请先运行一次 leaveOpen 任务');
  }
  if (options.dryRun) {
    return { action: options.action, accountRef: options.accountRef, port: found.port, dryRun: true, status: 'dry_run_ready' };
  }
  const conn = await cdpConnect(found.port);
  try {
    if (options.action === 'cdp_click') {
      const { x, y } = options;
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await sleepAbort(ctx, 2500);
    }
    const shot = await conn.send('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
    const dataUri = await captureJpegDataUri(ctx, shot.data || '');
    let bodyText = '';
    try {
      const ev = await conn.send('Runtime.evaluate', { expression: '(document.body&&document.body.innerText||"").replace(/\\s+/g," ").slice(0,600)', returnByValue: true });
      bodyText = ev?.result?.value || '';
    } catch { /* ignore */ }
    return {
      action: options.action,
      accountRef: options.accountRef,
      port: found.port,
      url: conn.target.url || '',
      title: conn.target.title || '',
      bodyText,
      dataUri,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    try { conn.ws.close(); } catch { /* ignore */ }
  }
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

  if (options.action === 'cdp_shot' || options.action === 'cdp_click') {
    if (!options.accountRef) {
      throw new sdk.SkillError('invalid_params', 'cdp_shot/cdp_click 需要 accountRef');
    }
    const profileDir = options.profileDir || sdk.ensureProfileDir(options.accountRef);
    return runCdpAction(ctx, options, profileDir);
  }

  let password = '';
  if (options.action === 'complete') {
    try {
      password = await resolvePassword(options);
    } catch {
      password = '';
    }
    if (!password) {
      throw new sdk.SkillError(
        'missing_credentials',
        '缺少注册口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有匹配条目',
      );
    }
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = options.profileDir || sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    if (options.action === 'complete' && options.dryRun) {
      return buildResult({
        accountRef: options.accountRef,
        email: options.email,
        username: options.username,
        action: options.action,
        status: 'dry_run_ready',
        dryRun: true,
        nextStep: '设置 dryRun=false 打开 confirmUrl 并提交注册（会消耗该确认链接）',
      });
    }

    progress(ctx, 5, '启动 Chrome');
    if (options.leaveOpen) {
      try {
        if (killPersistentChrome(profileDir)) {
          log(ctx, 'info', 'closed previous persistent Chrome window');
          await sleepAbort(ctx, 1200);
        }
      } catch { /* ignore */ }
    }
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    try {
    if (options.action === 'submit_email') {
      const r = await submitEmail(ctx, page, options, deadline);
      if (r.dryRun) {
        const shot = await saveScreenshot(page, options, 'nairaland-email-form-dryrun.png');
        return {
          ...buildResult({
            accountRef: options.accountRef,
            email: options.email,
            action: options.action,
            status: 'dry_run_ready',
            dryRun: true,
            nextStep: '设置 dryRun=false 提交邮箱并触发 Nairaland 确认邮件',
          }),
          screenshot: shot,
        };
      }
      const shot = await saveScreenshot(page, options, 'nairaland-email-sent.png');
      return {
        ...buildResult({
          accountRef: options.accountRef,
          email: options.email,
          username: options.username,
          action: options.action,
          status: 'email_sent',
          emailSent: true,
          dryRun: false,
          nextStep: '读取该邮箱收到的 Nairaland - Email Confirmation 邮件，把 /register?email=...&validcode=... 链接作为 confirmUrl 再次运行（action=complete）',
        }),
        screenshot: shot,
      };
    }

    // complete
    const r = await completeRegistration(ctx, page, options, password, deadline);
    const shot = await saveScreenshot(page, options, 'nairaland-registered.png');
    return {
      ...buildResult({
        accountRef: options.accountRef,
        email: options.email,
        username: options.username,
        action: options.action,
        status: 'registered',
        emailSent: true,
        loggedIn: Boolean(r.loggedIn),
        dryRun: false,
        nextStep: r.loggedIn ? null : '注册已提交但未确认登录态，可人工打开 Nairaland 复核',
      }),
      screenshot: shot,
    };
    } catch (error) {
      if (error?.challengeTimeout && options.leaveOpen && !options.headless) {
        const targetUrl = error.targetUrl || CONFIRM_EMAIL_URL;
        try {
          await handle?.close?.();
        } catch { /* ignore */ }
        handle = null;
        let spawned = null;
        try {
          spawned = await spawnPersistentChrome(profileDir, targetUrl, ctx);
        } catch (spawnError) {
          throw new sdk.SkillError(
            'need_human',
            `Cloudflare 挑战未自动通过，且保留持久 Chrome 窗口失败：${spawnError?.message ?? spawnError}；请人工在终端打开 ${new URL(targetUrl).origin} 完成验证后重跑`,
          );
        }
        throw new sdk.SkillError(
          'need_human',
          `Cloudflare 挑战未自动通过：已在终端保留有头 Chrome 窗口（profile=${options.accountRef}，CDP 端口 ${spawned.port}）。请用 system.remote_ui observe 截图、act 点击验证框通过后重跑本 skill`,
        );
      }
      throw error;
    }
  } finally {
    try {
      await handle?.close?.();
    } catch {
      // 关闭失败不影响结果。
    }
  }
}
