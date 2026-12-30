// skill: autosandcartalk.account_register@0.1.1
//
// Autos and Car Talk（www.autosandcartalk.com，XenForo）注册/验证/登录（浏览器自动化）：
//   action=register     打开 /register：字段名是动态 hash，按 autocomplete/type 定位
//                       （用户名 autocomplete=username、邮箱 type=email、必填密码 input[type=password][required]）
//                       勾选 accept 条款，等待 10 秒计时；站点要求 Google reCAPTCHA 人机验证。
//                       检测到 reCAPTCHA 时不做任何识别/点击/绕过，直接抛 need_human（dryRun 则返回 captchaVisible 提示）。
//   action=verify_email 打开邮件里的确认链接（autosandcartalk.com 的 /account/confirmation、/register、/confirm 等）
//   action=login        打开 /login 填 login（用户名或邮箱）+ password，检测退出链接/登录态
//
// dryRun 默认 true：只打开页面检查表单/人机验证状态，不提交、不消耗确认链接。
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

export const id = 'autosandcartalk.account_register';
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

async function captchaVisible(page) {
  for (const frame of page.frames()) {
    if (!/recaptcha/i.test(frame.url())) continue;
    const text = await frame.locator('body').innerText().catch(() => '');
    if (/Verify you are human|进行人机身份验证|I'm not a robot|reCAPTCHA/i.test(text)) return true;
    try {
      if ((await frame.locator('#recaptcha-anchor').count()) > 0) return true;
    } catch { /* ignore */ }
  }
  return false;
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
      throw new sdk.SkillError('missing_credentials', '缺少 Autos and Car Talk 口令：任务未传 password，且 ~/.ops/secrets/sites.json 中没有 autosandcartalk-<localpart> 或匹配邮箱的条目');
    }
  }

  if (options.action === 'verify_email' && options.dryRun) {
    return buildResult({ email: options.email, action: 'verify_email', status: 'dry_run_ready', dryRun: true, nextStep: '设置 dryRun=false 打开确认链接验证' });
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    if (options.action === 'register') {
      await gotoWithRetry(ctx, page, SITE.registerUrl);
      const ready = await waitUntil(ctx, page, async (p) => (await p.locator('input[autocomplete="username"][required]').count()) > 0, Math.min(deadline, Date.now() + 25000));
      if (!ready) throw new sdk.SkillError('selector_timeout', 'Autos and Car Talk 注册页未出现表单');
      await sleepAbort(ctx, 2500);
      const hasCaptcha = await captchaVisible(page);
      if (options.dryRun) {
        const shot = await saveScreenshot(page, options.artifactDir, 'autosandcartalk-register-dryrun.png');
        return {
          ...buildResult({
            email: options.email, username: options.username, action: 'register', status: 'dry_run_ready', dryRun: true,
            nextStep: hasCaptcha
              ? '注册页当前显示 reCAPTCHA 人机验证；需人工在有头 Chrome 完成验证并提交（skill 不会自动过验证码）'
              : '设置 dryRun=false 填写并提交注册（若出现 reCAPTCHA 会返回 need_human）',
          }),
          screenshot: shot,
          captchaVisible: hasCaptcha,
        };
      }
      if (hasCaptcha) {
        await saveScreenshot(page, options.artifactDir, 'autosandcartalk-captcha.png');
        throw new sdk.SkillError(
          'need_human',
          'Autos and Car Talk 注册页出现 Google reCAPTCHA 人机验证；本 skill 不识别/不自动完成验证码。请人工在有头 Chrome 打开 https://www.autosandcartalk.com/register 填写并完成验证提交，然后从邮件确认链接运行 action=verify_email',
        );
      }
      const uname = page.locator('input[autocomplete="username"][required]').first();
      await uname.fill(options.username);
      await page.locator('input[type="email"][required]').first().fill(options.email);
      await page.locator('input[type="password"][required]').first().fill(password);
      const acc = page.locator('input[name="accept"]').first();
      if (await acc.count() && !(await acc.isChecked().catch(() => false))) await acc.check({ force: true }).catch(() => {});
      // 等 10 秒提交计时
      await sleepAbort(ctx, 11000);
      if (await captchaVisible(page)) {
        await saveScreenshot(page, options.artifactDir, 'autosandcartalk-captcha.png');
        throw new sdk.SkillError('need_human', 'Autos and Car Talk 注册需要人工完成 reCAPTCHA 人机验证；本 skill 不会自动绕过验证码');
      }
      const btn = page.locator('#js-signUpButton, button[type="submit"]:has-text("Register")').first();
      const btnVisible = await btn.isVisible().catch(() => false);
      if (!btnVisible) throw new sdk.SkillError('selector_timeout', '注册按钮不可见或尚未就绪');
      await btn.click({ timeout: 10000 });
      const end = Math.min(deadline, Date.now() + 30000);
      let outcome = 'timeout';
      await waitUntil(ctx, page, async (p) => {
        const text = await bodyText(p);
        if (/confirm(?:ation)? (?:email|account)|email.*(?:sent|confirmation)|verify your email|check your email/i.test(text)) { outcome = 'sent'; return true; }
        if (/Sign out|Log out/i.test(text)) { outcome = 'registered'; return true; }
        if (/error|captcha|verify you are human|进行人机身份验证|already (?:in use|taken)/i.test(text) && !/Register/i.test(text)) { outcome = 'error'; return true; }
        return false;
      }, end);
      if (outcome === 'sent' || outcome === 'registered') {
        const sent = outcome === 'sent';
        return {
          ...buildResult({
            email: options.email, username: options.username, action: 'register',
            status: sent ? 'email_verification_sent' : 'registered', emailVerified: !sent, loggedIn: !sent,
            nextStep: sent ? '去该邮箱查 Autos and Car Talk 确认邮件，把确认链接作为 verifyUrl 运行 action=verify_email' : null,
          }),
          screenshot: await saveScreenshot(page, options.artifactDir, 'autosandcartalk-register-result.png'),
        };
      }
      await saveScreenshot(page, options.artifactDir, 'autosandcartalk-register-unconfirmed.png');
      throw new sdk.SkillError('register_failed', `Autos and Car Talk 注册未确认成功：${(await bodyText(page)).slice(0, 240)}`);
    }

    if (options.action === 'verify_email') {
      await gotoWithRetry(ctx, page, options.verifyUrl);
      const end = Math.min(deadline, Date.now() + 25000);
      let outcome = 'timeout';
      await waitUntil(ctx, page, async (p) => {
        const text = await bodyText(p);
        if (/(?:account|email).*(?:confirmed|verified|activated)|now active|registration (?:is )?complete|welcome/i.test(text)) { outcome = 'ok'; return true; }
        if (/invalid|expired|not found|error/i.test(text)) { outcome = 'error'; return true; }
        if ((await p.locator('a[href*="logout"]').count()) > 0) { outcome = 'ok'; return true; }
        return false;
      }, end);
      if (outcome === 'ok') {
        return buildResult({ email: options.email, username: options.username, action: 'verify_email', status: 'email_verified', emailVerified: true, nextStep: '可用 action=login 验证登录' });
      }
      await saveScreenshot(page, options.artifactDir, 'autosandcartalk-verify-failed.png');
      throw new sdk.SkillError('email_verify_failed', `Autos and Car Talk 邮箱验证失败：${(await bodyText(page)).slice(0, 200)}`);
    }

    // login
    await gotoWithRetry(ctx, page, SITE.loginUrl);
    const detected = await waitUntil(ctx, page, async (p) => (await p.locator('input[name="login"]').count()) > 0
      || (await p.locator('a[href*="logout"]').count()) > 0, Math.min(deadline, Date.now() + 25000));
    if (!detected) throw new sdk.SkillError('selector_timeout', 'Autos and Car Talk 登录页未出现登录表单');
    if ((await page.locator('a[href*="logout"]').count()) > 0 && (await page.locator('input[name="login"]').count()) === 0) {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'login_ok', emailVerified: true, loggedIn: true });
    }
    if (options.dryRun) {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'dry_run_ready', dryRun: true, nextStep: '设置 dryRun=false 填写登录表单' });
    }
    await page.locator('input[name="login"]').first().fill(options.email);
    await page.locator('input[name="password"]').first().fill(password);
    await sleepAbort(ctx, 1500);
    if (await captchaVisible(page)) {
      throw new sdk.SkillError('need_human', 'Autos and Car Talk 登录页出现 reCAPTCHA 人机验证，请人工在有头 Chrome 完成登录');
    }
    const btn = page.locator('button[type="submit"]:has-text("Log in"), input[type="submit"][value*="Log in"]').first();
    if (await btn.count()) await btn.click(); else await page.locator('input[name="password"]').first().press('Enter');
    const end = Math.min(deadline, Date.now() + 30000);
    let result = 'timeout';
    await waitUntil(ctx, page, async (p) => {
      const text = await bodyText(p);
      if ((await p.locator('a[href*="logout"]').count()) > 0 || /Log out|Sign out/i.test(text)) { result = 'ok'; return true; }
      if (/incorrect|invalid|error/i.test(text) && !/Log in/i.test(text)) { result = 'error'; return true; }
      return false;
    }, end);
    if (result === 'ok') {
      return buildResult({ email: options.email, username: options.username, action: 'login', status: 'login_ok', emailVerified: true, loggedIn: true });
    }
    await saveScreenshot(page, options.artifactDir, 'autosandcartalk-login-failed.png');
    throw new sdk.SkillError('login_failed', `Autos and Car Talk 登录失败：${(await bodyText(page)).slice(0, 200)}`);
  } finally {
    try { await handle?.close?.(); } catch { /* ignore */ }
  }
}
