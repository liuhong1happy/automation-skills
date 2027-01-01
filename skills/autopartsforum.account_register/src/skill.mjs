// skill: autopartsforum.account_register@0.1.1
//
// Auto Parts Forum（www.autopartsforum.com，Invision Community）注册/验证/登录（浏览器自动化）：
//   action=register     打开 /register 填 username/email/password/password_confirm + 勾选条款 →
//                       点 Create my Account（站点为 invisible reCAPTCHA；若弹出挑战，autoCaptcha=true（默认）时
//                       通过依赖 core.recaptcha（底层 core.ocr 服务端 OCR）自动点选完成，失败返回 need_human）
//   action=verify_email 打开邮件里的验证链接（/register?do=validate...），点 Validate my account；
//                       通过后通常直接登录并跳回首页
//   action=login        打开 /login 填 auth（邮箱或用户名）+ password，点 Sign In，检测页面出现 Sign Out
//
// dryRun 默认 true：只打开页面检查表单存在，不提交、不消耗验证链接。
// 口令不写日志、不返回。
//
// 错误码：invalid_params / missing_credentials / browser_launch_failed /
//         page_load_timeout / selector_timeout / need_human / register_failed /
//         email_verify_failed / login_failed。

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
import { challengePresent, solveRecaptcha } from '../deps/core.recaptcha/src/recaptcha.mjs';

export const id = 'autopartsforum.account_register';
export const version = '0.1.1';

function log(ctx, level, message) { try { ctx.log?.(level, message); } catch { /* ignore */ } }
function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError' || error?.code === 'aborted';
}
function sleepAbort(ctx, ms) {
  const { sdk, signal } = ctx;
  const wait = new Promise((resolve) => setTimeout(resolve, ms));
  return sdk.abortable ? sdk.abortable(wait, signal) : wait;
}

async function bodyText(page) {
  try { return (await page.locator('body').innerText()).replace(/\s+/g, ' '); } catch { return ''; }
}

async function resolvePassword(options) {
  if (options.password) return options.password;
  let secrets = null;
  try {
    secrets = JSON.parse(await readFile(path.join(os.homedir(), '.ops', 'secrets', 'sites.json'), 'utf8'));
  } catch { secrets = null; }
  return pickSecret(secrets, { email: options.email, username: options.username });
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
    throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
  }
}

async function gotoWithRetry(ctx, page, url, tries = 3) {
  const { sdk, signal } = ctx;
  let lastError = null;
  for (let i = 0; i < tries; i += 1) {
    if (signal?.aborted) throw new sdk.AbortError();
    try {
      await sdk.abortable(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }), signal);
      return;
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      lastError = error;
      await sleepAbort(ctx, 2000);
    }
  }
  throw new sdk.SkillError('page_load_timeout', `打开 ${url} 失败：${lastError?.message ?? lastError}`);
}

async function waitUntil(ctx, page, predicate, deadline, intervalMs = 800) {
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await predicate(page)) return true;
    if (Date.now() >= deadline) return false;
    await sleepAbort(ctx, intervalMs);
  }
}

async function saveScreenshot(page, artifactDir, name) {
  if (!artifactDir) return null;
  try { await page.screenshot({ path: path.join(artifactDir, name), fullPage: false }); return name; } catch { return null; }
}

function isLoggedInText(text) {
  return /Sign Out|Sign out|Signing Out|My Account|Account Settings|Profile/i.test(text) && !/Create my Account|Register/i.test(text);
}

async function solveCaptchaIfPresent(ctx, page, options, tag) {
  const { sdk } = ctx;
  // invisible reCAPTCHA 可能预先注入隐藏 iframe，只有挑战真正弹出时才处理
  await sleepAbort(ctx, 1500);
  if (!(await challengePresent(page))) return false;
  if (options.autoCaptcha === false) {
    await saveScreenshot(page, options.artifactDir, `autopartsforum-${tag}-captcha.png`);
    throw new sdk.SkillError('need_human', 'Auto Parts Forum 出现 reCAPTCHA 人机验证（autoCaptcha=false 时需人工在有头 Chrome 完成）');
  }
  let solved;
  try {
    solved = await solveRecaptcha(ctx, page, options, options.artifactDir);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    await saveScreenshot(page, options.artifactDir, `autopartsforum-${tag}-captcha-failed.png`);
    throw error;
  }
  if (!solved.solved) {
    await saveScreenshot(page, options.artifactDir, `autopartsforum-${tag}-captcha-failed.png`);
    throw new sdk.SkillError('need_human', `Auto Parts Forum reCAPTCHA 自动识别未通过：${solved.reason || 'OCR 未选中正确格子'}`);
  }
  log(ctx, 'info', `reCAPTCHA solved via core.recaptcha rounds=${solved.rounds}`);
  return true;
}

async function waitSubmitOutcome(ctx, page, deadlineMs) {
  let outcome = 'timeout';
  const end = Math.min(Date.now() + deadlineMs, Date.now() + 30000);
  await waitUntil(ctx, page, async (p) => {
    const text = await bodyText(p);
    if (/confirm your email|We sent an email|contains a link you need to click|confirm your account/i.test(text)) { outcome = 'sent'; return true; }
    if (/already (?:in use|taken|exists)|is not available|error|invalid|captcha|verify you are human|进行人机身份验证/i.test(text) && !/Create my Account/i.test(text)) { outcome = 'error'; return true; }
    if (/Sign Out/i.test(text) && !/Please confirm your email/i.test(text)) { outcome = 'registered'; return true; }
    return false;
  }, end);
  return outcome;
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
      throw new sdk.SkillError('missing_credentials', '缺少 Auto Parts Forum 口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有 autopartsforum-<localpart> 或匹配邮箱的条目');
    }
  }

  if (options.action === 'verify_email' && options.dryRun) {
    return buildResult({ email: options.email, action: options.action, status: 'dry_run_ready', dryRun: true, nextStep: '设置 dryRun=false 打开验证链接并点击 Validate my account' });
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    if (options.action === 'register') {
      await gotoWithRetry(ctx, page, SITE.registerUrl);
      const ready = await waitUntil(ctx, page, async (p) => (await p.locator('#elInput_username').count()) > 0, Math.min(deadline, Date.now() + 25000));
      if (!ready) throw new sdk.SkillError('selector_timeout', 'Auto Parts Forum 注册页未出现表单');
      if (options.dryRun) {
        const shot = await saveScreenshot(page, options.artifactDir, 'autopartsforum-register-dryrun.png');
        return { ...buildResult({ email: options.email, username: options.username, action: 'register', status: 'dry_run_ready', dryRun: true, nextStep: '设置 dryRun=false 填写并提交注册' }), screenshot: shot };
      }
      await page.locator('#elInput_username').fill(options.username);
      await page.locator('#elInput_email_address').fill(options.email);
      await page.locator('#elInput_password').fill(password);
      await page.locator('#elInput_password_confirm').fill(password);
      await sleepAbort(ctx, 2000);
      const terms = page.locator('input[name="reg_agreed_terms_checkbox"]').first();
      if (await terms.count() && !(await terms.isChecked().catch(() => false))) {
        await terms.check({ force: true }).catch(() => {});
      }
      await sleepAbort(ctx, 500);
      const btn = page.locator('button:has-text("Create my Account"), button:has-text("Create Account")').first();
      if (!(await btn.count())) throw new sdk.SkillError('selector_timeout', '未找到 Create my Account 按钮');
      await btn.click({ timeout: 10000 });

      let outcome = await waitSubmitOutcome(ctx, page, Math.min(deadline, Date.now() + 30000) - Date.now());
      if (outcome !== 'sent' && outcome !== 'registered') {
        if (await solveCaptchaIfPresent(ctx, page, options, 'register')) {
          // 验证完成后若表单还在，重新提交（invisible reCAPTCHA 有时会自动提交）
          const retryBtn = page.locator('button:has-text("Create my Account"), button:has-text("Create Account")').first();
          if (await retryBtn.count().catch(() => 0) && await retryBtn.isVisible().catch(() => false)) {
            await retryBtn.click({ timeout: 10000 }).catch(() => {});
          }
          outcome = await waitSubmitOutcome(ctx, page, Math.min(deadline, Date.now() + 30000) - Date.now());
        }
      }
      if (outcome === 'sent' || outcome === 'registered') {
        const shot = await saveScreenshot(page, options.artifactDir, 'autopartsforum-register-result.png');
        const sent = outcome === 'sent';
        return {
          ...buildResult({
            email: options.email, username: options.username, action: 'register',
            status: sent ? 'email_verification_sent' : 'registered',
            emailVerified: !sent, loggedIn: !sent,
            nextStep: sent ? '去该邮箱查 Auto Parts Forum 邮件（You must validate your account to continue），把验证链接作为 verifyUrl 运行 action=verify_email' : null,
          }),
          screenshot: shot,
        };
      }
      await saveScreenshot(page, options.artifactDir, 'autopartsforum-register-unconfirmed.png');
      throw new sdk.SkillError('register_failed', `Auto Parts Forum 注册提交后未见成功/待验证提示：${(await bodyText(page)).slice(0, 200)}`);
    }

    if (options.action === 'verify_email') {
      await gotoWithRetry(ctx, page, options.verifyUrl);
      const end = Math.min(deadline, Date.now() + 25000);
      const hasButton = await waitUntil(ctx, page, async (p) => (await p.getByRole('button', { name: /Validate my account/i }).count()) > 0
        || /validated|already validated|account is already/i.test(await bodyText(p)), end);
      if (!hasButton) {
        const text = await bodyText(page);
        if (/invalid|expired|error|not found/i.test(text)) {
          throw new sdk.SkillError('email_verify_failed', `Auto Parts Forum 验证链接无效或已过期：${text.slice(0, 200)}`);
        }
        throw new sdk.SkillError('selector_timeout', '验证链接页未出现 Validate my account 按钮');
      }
      const btn = page.getByRole('button', { name: /Validate my account/i }).first();
      if (await btn.count()) {
        await btn.click({ timeout: 10000 });
        await sleepAbort(ctx, 4000);
      }
      const text = await bodyText(page);
      const ok = /Sign Out|validated|account has been validated|VALIDATED/i.test(text)
        || !/almost there/i.test(text) && !/register/i.test(new URL(page.url()).pathname);
      if (!ok) {
        await saveScreenshot(page, options.artifactDir, 'autopartsforum-verify-failed.png');
        throw new sdk.SkillError('email_verify_failed', `Auto Parts Forum 账号验证未确认成功：${text.slice(0, 200)}`);
      }
      return buildResult({ email: options.email, username: options.username, action: 'verify_email', status: 'email_verified', emailVerified: true, nextStep: '可用 action=login 验证登录' });
    }

    // login
    await gotoWithRetry(ctx, page, SITE.loginUrl);
    const detected = await waitUntil(ctx, page, async (p) => {
      if ((await p.locator('input[name="auth"]').count()) > 0) return true;
      return (await p.locator('a[href*="logout"]').count()) > 0;
    }, Math.min(deadline, Date.now() + 25000));
    if (!detected) throw new sdk.SkillError('selector_timeout', 'Auto Parts Forum 登录页未出现登录表单');
    if ((await page.locator('input[name="auth"]').count()) === 0 && (await page.locator('a[href*="logout"]').count()) > 0) {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'login_ok', emailVerified: true, loggedIn: true });
    }
    const auth = page.locator('input[name="auth"]').first();
    const pwInput = page.locator('input[name="password"]').first();
    if (options.dryRun) {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'dry_run_ready', dryRun: true, nextStep: '设置 dryRun=false 填写登录表单' });
    }
    await auth.fill(options.email);
    await pwInput.fill(password);
    const signIn = page.getByRole('button', { name: /^Sign In$/i }).first();
    if (await signIn.count()) await signIn.click(); else await pwInput.press('Enter');
    let result = 'timeout';
    const waitLogin = async () => {
      result = 'timeout';
      const end = Math.min(deadline, Date.now() + 30000);
      await waitUntil(ctx, page, async (p) => {
        const text = await bodyText(p);
        if ((await p.locator('a[href*="logout"]').count()) > 0 || /Sign Out/i.test(text)) { result = 'ok'; return true; }
        if (!/Sign In/i.test(text) && /password.*incorrect|invalid|not validated|must validate|trouble|error/i.test(text)) { result = 'error'; return true; }
        return false;
      }, end);
    };
    await waitLogin();
    if (result !== 'ok') {
      if (await solveCaptchaIfPresent(ctx, page, options, 'login')) {
        const retrySignIn = page.getByRole('button', { name: /^Sign In$/i }).first();
        if (await retrySignIn.count().catch(() => 0) && await retrySignIn.isVisible().catch(() => false)) {
          await retrySignIn.click().catch(() => {});
        } else if (await pwInput.count().catch(() => 0)) {
          await pwInput.press('Enter').catch(() => {});
        }
        await waitLogin();
      }
    }
    if (result === 'ok') {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'login_ok', emailVerified: true, loggedIn: true });
    }
    await saveScreenshot(page, options.artifactDir, 'autopartsforum-login-failed.png');
    throw new sdk.SkillError('login_failed', `Auto Parts Forum 登录失败：${(await bodyText(page)).slice(0, 200)}`);
  } finally {
    try { await handle?.close?.(); } catch { /* ignore */ }
  }
}
