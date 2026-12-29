// skill: outlook.bind_recovery_email@0.1.0
//
// 给 Microsoft/Hotmail/Outlook 账号绑定备用邮箱（默认 liuhong1.happy@gmail.com），
// 可选同时把账号口令改为 newPassword。
//
// 流程：
//   1. 用持久 Chrome profile（默认 outlook-<邮箱 localpart>）打开 account.live.com/proofs/Manage；
//      未登录时走 login.live.com 登录（自动跳过 passkey 引导与「保持登录」提示）；
//   2. 若页面是「帮助保护你的帐户」引导页：点「添加电子邮件」→ 填备用邮箱 → 发验证码；
//      若「证明你的身份的方法」里已出现备用邮箱则视为已绑定（幂等）；
//   3. 读取验证码：优先任务参数 code；否则用本机 Gmail 网页登录态持久 profile
//      （默认 gmail-main，未登录自动尝试 youtube-main）搜索 from:microsoft 邮件，
//      按脱敏地址匹配目标账号并抽取安全代码；填 6 位数字框后回查「证明你的身份的方法」页确认；
//   4. 可选：newPassword 非空时打开 account.live.com/password/Change 改密并确认表单消失。
//
// dryRun 默认 true：只检查登录态与是否已绑定，不点「添加电子邮件」、不发送验证码、不改密。
// 口令只在内存中使用，不写日志/不返回结果。
//
// 错误码：invalid_params / missing_credentials / browser_launch_failed / page_load_timeout /
//         login_failed / need_human / code_read_failed / code_rejected / bind_failed /
//         password_change_failed / selector_timeout。

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_GMAIL_PROFILES,
  GMAIL_SEARCH_QUERY,
  GMAIL_URL,
  PASSWORD_CHANGE_URL,
  ParamError,
  SECURITY_URL,
  buildResult,
  extractCode,
  hasUsePasswordOption,
  isBackupBound,
  isCodePage,
  isCodeRejected,
  isInterruptPage,
  isLoginError,
  isPasskeyPrompt,
  isProofsPage,
  isProofsPageText,
  isStaySignedIn,
  maskEmail,
  normalizeParams,
  pickSecret,
} from './lib.mjs';

export const id = 'outlook.bind_recovery_email';
export const version = '0.1.0';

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
  return pickSecret(secrets, options.email, options.accountRef);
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
  } catch (error) {
    return '';
  }
}

function remaining(deadline) {
  return Math.max(1000, deadline - Date.now());
}

async function gotoWithRetry(ctx, page, url, tries = 3) {
  const { sdk, signal } = ctx;
  let lastError = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (signal?.aborted) throw new sdk.AbortError();
    try {
      await sdk.abortable(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 }),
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
    `failed to open ${url}: ${lastError?.message ?? lastError}`,
  );
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    try {
      if (await loc.count() && await loc.isVisible()) return loc;
    } catch {
      // 继续尝试下一个选择器。
    }
  }
  return null;
}

async function clickFirst(page, selectors) {
  for (const selector of selectors) {
    const loc = page.locator(selector).first();
    try {
      if (await loc.count() && await loc.isVisible()) {
        await loc.click({ timeout: 8000 });
        return true;
      }
    } catch {
      // 继续尝试下一个选择器。
    }
  }
  return false;
}

async function clickText(page, texts) {
  for (const text of texts) {
    const loc = page.getByText(text, { exact: false }).first();
    try {
      if (await loc.count() && await loc.isVisible()) {
        await loc.click({ timeout: 8000 });
        return true;
      }
    } catch {
      // 继续尝试下一个文案。
    }
  }
  return false;
}

async function clickButtonRole(page, names) {
  for (const name of names) {
    const loc = page.getByRole('button', { name }).first();
    try {
      if (await loc.count() && await loc.isVisible()) {
        await loc.click({ timeout: 8000 });
        return true;
      }
    } catch {
      // 继续尝试下一个按钮文案。
    }
  }
  return false;
}

async function waitUntil(ctx, page, predicate, deadline, intervalMs = 700) {
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await predicate(page)) return true;
    if (Date.now() >= deadline) return false;
    await sleepAbort(ctx, intervalMs);
  }
}

async function dismissLoginPrompts(ctx, page) {
  // 返回 true 表示还在处理引导提示（调用方继续轮询）。
  const text = await bodyText(page);
  const url = page.url();
  if (isLoginError(text)) {
    throw new ctx.sdk.SkillError('login_failed', 'Microsoft 登录失败：账号或口令不正确/被锁定');
  }
  if (isPasskeyPrompt(text, url)) {
    await clickButtonRole(page, ['取消', 'Cancel']);
    if (!(await clickFirst(page, ['button:has-text("取消")', 'button:has-text("Cancel")', 'input[value="取消"]', 'input[value="Cancel"]']))) {
      log(ctx, 'warn', 'passkey 引导页未找到取消按钮');
    }
    await sleepAbort(ctx, 2200);
    return true;
  }
  if (isStaySignedIn(text)) {
    if (!(await clickButtonRole(page, ['是', 'Yes']))) {
      await clickFirst(page, ['#idSIButton9']);
    }
    await sleepAbort(ctx, 2200);
    return true;
  }
  return false;
}

async function performLogin(ctx, page, options, password, deadline) {
  progress(ctx, 20, '登录 Microsoft 帐户');

  // 有些会话会记住账号，只显示「输入你的密码」而没有邮箱输入框。
  const emailInput = await firstVisible(page, [
    'input[type="email"]',
    'input[name="loginfmt"]',
    '#i0116',
  ]);
  if (emailInput) {
    await emailInput.fill(options.email);
    await sleepAbort(ctx, 500);
    await emailInput.press('Enter');

    // 等密码框或「使用密码」选项出现（新绑定备用邮箱的账号可能先要求邮箱验证码）。
    await waitUntil(ctx, page, async (p) => {
      const text = await bodyText(p);
      if (isLoginError(text)) return true;
      const hasPw = await p.locator('input[type="password"]').count();
      return hasPw > 0 || hasUsePasswordOption(text);
    }, Math.min(deadline, Date.now() + 45000));

    let text = await bodyText(page);
    if (isLoginError(text)) {
      throw new ctx.sdk.SkillError('login_failed', 'Microsoft 登录失败：账号或口令不正确');
    }
    if (hasUsePasswordOption(text)) {
      await clickText(page, ['使用密码', 'Use your password']);
      await sleepAbort(ctx, 2000);
    }
  }

  const pwDeadline = Math.min(deadline, Date.now() + 30000);
  await waitUntil(ctx, page, async (p) => (await p.locator('input[type="password"]').count()) > 0, pwDeadline);
  const pwInput = await firstVisible(page, ['input[type="password"]', '#i0118']);
  if (!pwInput) {
    throw new ctx.sdk.SkillError('login_failed', '登录页未出现密码输入框（可能需要人工验证）');
  }
  await pwInput.fill(password);
  await sleepAbort(ctx, 500);
  await pwInput.press('Enter');
  await sleepAbort(ctx, 4500);

  for (let i = 0; i < 30; i += 1) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await dismissLoginPrompts(ctx, page)) continue;
    const url = page.url();
    const text = await bodyText(page);

    // 登录保护：向备用邮箱发送验证码时自动读 Gmail 并填入。
    const codeInputs = await page.locator('input[id^="codeEntry-"]').count().catch(() => 0);
    if (codeInputs > 0 || (isCodePage(text) && /login\.live\.com|login\.microsoft\.com|ppsecure/.test(url))) {
      let code = options.code;
      if (!code) {
        const r = await readGmailCode(ctx, options, deadline);
        if (r?.code) code = r.code;
      }
      if (!code) {
        throw new ctx.sdk.SkillError('code_read_failed', '登录需要邮箱验证码，但 Gmail 中未读取到验证码');
      }
      await enterCode(ctx, page, code);
      await sleepAbort(ctx, 3500);
      continue;
    }

    const hasLoginInputs = (await page.locator('input[type="password"]').count()) > 0
      || (await page.locator('input[type="email"], input[name="loginfmt"]').count()) > 0;
    const onLoginHost = /login\.live\.com|login\.microsoft\.com/.test(url);
    if (!onLoginHost || (!hasLoginInputs && !/ppsecure/.test(url))) break;
    await sleepAbort(ctx, 1200);
  }

  const text = await bodyText(page);
  if (isLoginError(text)) {
    throw new ctx.sdk.SkillError('login_failed', 'Microsoft 登录失败：账号或口令不正确');
  }
}

async function waitSecurityState(ctx, page, deadline, waitMs = 45000) {
  const end = Math.min(deadline, Date.now() + waitMs);
  let state = 'unknown';
  await waitUntil(ctx, page, async (p) => {
    const url = p.url();
    const text = await bodyText(p);
    if (isInterruptPage(text, url) || /帮助保护你的帐户|Help protect your account/i.test(text)) {
      state = 'interrupt';
      return true;
    }
    if (isProofsPage(text, url) && (isProofsPageText(text) || /@/.test(text))) {
      state = 'proofs';
      return true;
    }
    const hasLoginInput = (await p.locator('input[type="email"], input[name="loginfmt"], input[type="password"]').count()) > 0;
    if (hasLoginInput && /login\.live\.com|login\.microsoft\.com|login\.srf/.test(url)) {
      state = 'login';
      return true;
    }
    return false;
  }, end);
  return state;
}

async function openSecurityPage(ctx, page, options, password, deadline) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    progress(ctx, 30, '打开 Microsoft 帐户安全页');
    await gotoWithRetry(ctx, page, SECURITY_URL);
    const state = await waitSecurityState(ctx, page, deadline);
    if (state === 'login') {
      await performLogin(ctx, page, options, password, deadline);
      continue;
    }
    if (state === 'interrupt' || state === 'proofs') return state;
    // 未知页面：再等一次
  }
  throw new ctx.sdk.SkillError(
    'login_failed',
    '打开 account.live.com/proofs/Manage 后既未登录也未进入安全信息页',
  );
}

// --- Gmail 验证码读取 -----------------------------------------------------------

async function readGmailCode(ctx, options, deadline) {
  const { sdk } = ctx;
  const profiles = options.gmailProfile ? [options.gmailProfile] : DEFAULT_GMAIL_PROFILES;
  const targetMask = maskEmail(options.backupEmail).toLowerCase();
  const targetEmail = options.backupEmail.toLowerCase();

  for (const profile of profiles) {
    if (Date.now() >= deadline) break;
    let gmailHandle = null;
    try {
      progress(ctx, 60, `读取 Gmail 验证码（${profile}）`);
      gmailHandle = await launchBrowser(ctx, sdk.ensureProfileDir(profile), true);
      const page = gmailHandle.page;
      try {
        await sdk.abortable(
          page.goto(GMAIL_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }),
          ctx.signal,
        );
      } catch {
        log(ctx, 'warn', `Gmail profile ${profile} 打开失败，尝试下一个`);
        continue;
      }
      await sleepAbort(ctx, 2000);
      if (/accounts\.google\.com|\/ServiceLogin/i.test(page.url())) {
        log(ctx, 'info', `Gmail profile ${profile} 未登录，尝试下一个`);
        continue;
      }
      const box = page.locator('input[name="q"]').first();
      let hasBox = false;
      try {
        await box.waitFor({ state: 'visible', timeout: 25000 });
        hasBox = true;
      } catch {
        hasBox = false;
      }
      if (!hasBox) {
        log(ctx, 'info', `Gmail profile ${profile} 未出现搜索框，尝试下一个`);
        continue;
      }
      const title = await page.title().catch(() => '');
      if (title.includes('@') && !title.toLowerCase().includes(targetEmail)) {
        log(ctx, 'info', `Gmail profile ${profile} 登录的不是目标备用邮箱，尝试下一个`);
        continue;
      }

      const searchDeadline = Math.min(deadline, Date.now() + 90000);
      let searched = false;
      while (Date.now() < searchDeadline) {
        if (ctx.signal?.aborted) throw new sdk.AbortError();
        try {
          await box.click({ timeout: 4000 }).catch(() => {});
          if (!searched) {
            await box.fill(GMAIL_SEARCH_QUERY, { timeout: 5000 });
          }
          await box.press('Enter');
        } catch {
          // 页面可能已切到邮件详情，回退到搜索页重试。
          await page.goto(GMAIL_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
          await sleepAbort(ctx, 1500);
          continue;
        }
        if (!searched) {
          for (let i = 0; i < 25 && !/#search\//.test(page.url()); i += 1) {
            await sleepAbort(ctx, 250);
          }
        }
        searched = true;
        await sleepAbort(ctx, 2500);

        const rows = page.locator('tr.zA:visible');
        const count = await rows.count().catch(() => 0);
        for (let idx = 0; idx < Math.min(count, 5); idx += 1) {
          let rowText = '';
          try {
            rowText = (await rows.nth(idx).innerText()).replace(/\s+/g, ' ');
          } catch {
            continue;
          }
          if (!/Microsoft|安全代码|security code/i.test(rowText)) continue;
          try {
            await rows.nth(idx).click({ timeout: 8000 });
          } catch {
            continue;
          }
          await sleepAbort(ctx, 1800);
          const body = await page.evaluate(() => {
            const bodies = [...document.querySelectorAll('div.a3s')].filter((el) => el.offsetParent !== null);
            return bodies.length ? (bodies[bodies.length - 1].innerText || '') : '';
          }).catch(() => '');
          const lower = body.toLowerCase();
          if (lower.includes(targetMask) || lower.includes(targetEmail)) {
            const code = extractCode(body);
            if (code) return { code, profile };
          }
          await page.goBack({ timeout: 15000 }).catch(() => {});
          await sleepAbort(ctx, 1800);
        }
        await sleepAbort(ctx, 3000);
      }
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      if (error instanceof sdk.SkillError) throw error;
      log(ctx, 'warn', `读取 Gmail profile ${profile} 失败：${error?.message ?? error}`);
    } finally {
      try {
        await gmailHandle?.close?.();
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
  return null;
}

async function enterCode(ctx, page, code) {
  const digits = String(code).split('');
  const inputs = page.locator('input[id^="codeEntry-"]');
  const count = await inputs.count();
  if (count >= digits.length) {
    for (let i = 0; i < digits.length; i += 1) {
      await inputs.nth(i).fill(digits[i]);
      await sleepAbort(ctx, 250);
    }
    return;
  }
  // 兜底：单输入框
  const single = await firstVisible(page, ['#floatingLabelInput9', 'input[type="text"]', 'input[type="tel"]']);
  if (!single) throw new ctx.sdk.SkillError('selector_timeout', '验证码页未找到输入框');
  await single.fill(String(code));
  await single.press('Enter');
}

async function waitBound(ctx, page, options, deadline) {
  const end = Math.min(deadline, Date.now() + 45000);
  let result = 'timeout';
  await waitUntil(ctx, page, async (p) => {
    const text = await bodyText(p);
    const url = p.url();
    const codeInputs = await p.locator('input[id^="codeEntry-"]').count();
    if (isCodeRejected(text)) {
      result = 'rejected';
      return true;
    }
    if (codeInputs === 0 && isProofsPage(text, url) && isBackupBound(text, options.backupEmail)) {
      result = 'bound';
      return true;
    }
    if (codeInputs === 0 && isProofsPageText(text) && isBackupBound(text, options.backupEmail)) {
      result = 'bound';
      return true;
    }
    return false;
  }, end);
  return result;
}

async function bindBackupEmail(ctx, page, options, deadline) {
  const { sdk } = ctx;
  // 点「添加电子邮件 / Add email」进入邮箱表单。
  const clicked = await clickFirst(page, [
    'button:has-text("添加电子邮件")',
    'a:has-text("添加电子邮件")',
    'input[value*="添加电子邮件"]',
    'button:has-text("Add email")',
    'a:has-text("Add email")',
    'input[value*="Add email"]',
  ]) || await clickText(page, ['添加电子邮件', 'Add email']);
  if (!clicked) {
    throw new sdk.SkillError('selector_timeout', '未找到「添加电子邮件」入口');
  }
  await sleepAbort(ctx, 2000);

  const emailInput = await firstVisible(page, [
    '#floatingLabelInput9',
    'input[type="email"]',
    'input[name="email"]',
    'input[type="text"]',
  ]);
  if (!emailInput) {
    throw new sdk.SkillError('selector_timeout', '未找到备用邮箱输入框');
  }
  await emailInput.fill(options.backupEmail);
  await sleepAbort(ctx, 500);
  if (!(await clickButtonRole(page, ['下一步', 'Next']))) {
    await emailInput.press('Enter');
  }
  await sleepAbort(ctx, 2500);

  const codeDeadline = Math.min(deadline, Date.now() + 35000);
  const codeReady = await waitUntil(ctx, page, async (p) => {
    const codeInputs = await p.locator('input[id^="codeEntry-"]').count();
    if (codeInputs > 0) return true;
    return isCodePage(await bodyText(p));
  }, codeDeadline);
  if (!codeReady) {
    throw new sdk.SkillError('selector_timeout', '提交备用邮箱后未出现验证码输入页');
  }
  return true;
}

async function addBackupFromProofsPage(ctx, page, options, deadline) {
  // 已经登录且已有其他证明方式（如手机）时，proofs 页提供「添加另一种登录帐户的方式」。
  const { sdk } = ctx;
  const opened = await clickFirst(page, [
    'button:has-text("添加另一种登录帐户的方式")',
    'a:has-text("添加另一种登录帐户的方式")',
    'button:has-text("Add a way to sign in")',
    'a:has-text("Add a way to sign in")',
    'button:has-text("添加登录方式")',
    'a:has-text("添加登录方式")',
    'button:has-text("Add sign-in method")',
  ]) || await clickText(page, ['添加另一种登录帐户的方式', 'Add a way to sign in', '添加登录方式', 'Add sign-in method']);
  if (!opened) {
    throw new sdk.SkillError('need_human', '当前安全信息页不是备用邮箱引导页，且未找到添加入口，请人工操作');
  }
  await sleepAbort(ctx, 2000);
  await clickFirst(page, [
    'button:has-text("电子邮件")',
    'a:has-text("电子邮件")',
    'button:has-text("Email")',
    'a:has-text("Email")',
    '[role="button"]:has-text("电子邮件")',
    '[role="button"]:has-text("Email")',
  ]);
  await sleepAbort(ctx, 2000);
  const emailInput = await firstVisible(page, [
    '#floatingLabelInput9',
    'input[type="email"]',
    'input[name="email"]',
    'input[type="text"]',
  ]);
  if (!emailInput) {
    throw new sdk.SkillError('need_human', '添加登录方式页未找到邮箱输入框，请人工操作');
  }
  await emailInput.fill(options.backupEmail);
  await sleepAbort(ctx, 500);
  if (!(await clickButtonRole(page, ['下一步', 'Next']))) {
    await emailInput.press('Enter');
  }
  await sleepAbort(ctx, 2500);
  const codeDeadline = Math.min(deadline, Date.now() + 35000);
  const codeReady = await waitUntil(ctx, page, async (p) => {
    const codeInputs = await p.locator('input[id^="codeEntry-"]').count();
    if (codeInputs > 0) return true;
    return isCodePage(await bodyText(p));
  }, codeDeadline);
  if (!codeReady) {
    throw new sdk.SkillError('selector_timeout', '提交备用邮箱后未出现验证码输入页');
  }
}

async function changePassword(ctx, page, options, deadline) {
  const { sdk } = ctx;
  progress(ctx, 85, '修改 Microsoft 帐户密码');
  await gotoWithRetry(ctx, page, PASSWORD_CHANGE_URL);

  // 若先出现「你的安全信息仍然准确吗?」页，点 Looks good。
  const looks = page.locator('#iLooksGood');
  const looksEnd = Math.min(deadline, Date.now() + 15000);
  await waitUntil(ctx, page, async (p) => {
    if (await looks.count().catch(() => 0) && await looks.isVisible().catch(() => false)) return true;
    return (await p.locator('#iPassword, input[name="Password"]').count()) > 0;
  }, looksEnd);
  if (await looks.count().catch(() => 0) && await looks.isVisible().catch(() => false)) {
    await looks.click().catch(() => {});
    await sleepAbort(ctx, 2500);
  }

  const pwDeadline = Math.min(deadline, Date.now() + 30000);
  await waitUntil(ctx, page, async (p) => (await p.locator('#iPassword, input[name="Password"]').count()) > 0, pwDeadline);
  const pw1 = await firstVisible(page, ['#iPassword', 'input[name="Password"]']);
  const pw2 = await firstVisible(page, ['#iRetypePassword', 'input[name="RetypePassword"]']);
  if (!pw1 || !pw2) {
    throw new sdk.SkillError('password_change_failed', '改密页未找到新密码输入框（可能需要人工验证）');
  }
  await pw1.fill(options.newPassword);
  await pw2.fill(options.newPassword);
  await sleepAbort(ctx, 400);
  const save = await firstVisible(page, ['#UpdatePasswordAction', 'input[type="submit"]']);
  if (!save) throw new sdk.SkillError('password_change_failed', '改密页未找到保存按钮');
  await save.click();

  // 保存后会跳转到 account.microsoft.com/security（部分网络环境不可达：变成错误页也算提交成功），
  // 只要密码表单消失且没有报错文案即视为成功。
  const resultEnd = Math.min(deadline, Date.now() + 25000);
  let outcome = 'timeout';
  await waitUntil(ctx, page, async (p) => {
    const text = await bodyText(p);
    const formVisible = await p.locator('#iPassword, input[name="Password"]').count() > 0
      && await p.locator('#iPassword, input[name="Password"]').first().isVisible().catch(() => false);
    if (/密码不符合要求|密码不满足|不符合密码策略|Password must|doesn't meet (?:the )?password|Password doesn't meet/i.test(text)) {
      outcome = 'error';
      return true;
    }
    if (isCodePage(text)) {
      outcome = 'need_human';
      return true;
    }
    if (!formVisible) {
      outcome = 'ok';
      return true;
    }
    return false;
  }, resultEnd);
  if (outcome === 'error') {
    throw new sdk.SkillError('password_change_failed', 'Microsoft 拒绝了新密码（不满足密码要求）');
  }
  if (outcome === 'need_human') {
    throw new sdk.SkillError('need_human', '改密后需要额外验证，请人工完成');
  }
  if (outcome !== 'ok') {
    throw new sdk.SkillError('password_change_failed', '改密提交后未确认到表单消失');
  }
  await sleepAbort(ctx, 1500);
  return true;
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

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    if (error instanceof ParamError) throw new sdk.SkillError(error.code, error.message);
    throw error;
  }

  let password;
  try {
    password = await resolvePassword(options);
  } catch (error) {
    password = null;
  }
  if (!password) {
    throw new sdk.SkillError(
      'missing_credentials',
      `缺少口令：任务未传 password，且 ~/.ops/secrets/sites.json 里没有与 ${maskEmail(options.email)} 匹配的条目`,
    );
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = options.profileDir || sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  try {
    progress(ctx, 5, '启动 Chrome');
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    const state = await openSecurityPage(ctx, page, options, password, deadline);
    log(ctx, 'info', `安全页状态：${state}（账号 ${maskEmail(options.email)}）`);

    let alreadyBound = false;
    let boundThisRun = false;
    let codeSource = null;
    const backupEmail = options.backupEmail;

    if (state === 'proofs') {
      const text = await bodyText(page);
      alreadyBound = isBackupBound(text, options.backupEmail);
      log(ctx, 'info', alreadyBound ? '备用邮箱已绑定，跳过添加' : '备用邮箱尚未绑定');
    }

    if (options.dryRun) {
      const shot = await saveScreenshot(page, options, 'outlook-security-dryrun.png');
      return {
        ...buildResult({
          accountRef: options.accountRef,
          email: options.email,
          backupEmail,
          status: 'dry_run_ready',
          alreadyBound,
          dryRun: true,
          nextStep: alreadyBound
            ? '备用邮箱已绑定；如需改密请设 dryRun=false 并提供 newPassword'
            : '设置 dryRun=false 执行绑定备用邮箱（必要时会读取 Gmail 验证码）',
        }),
        screenshot: shot,
      };
    }

    if (!alreadyBound) {
      progress(ctx, 45, '填写备用邮箱');
      if (state === 'interrupt') {
        await bindBackupEmail(ctx, page, options, deadline);
      } else {
        await addBackupFromProofsPage(ctx, page, options, deadline);
      }

      progress(ctx, 65, '获取验证码');
      let code = options.code;
      codeSource = code ? 'param' : null;
      if (!code) {
        const r = await readGmailCode(ctx, options, deadline);
        if (r?.code) {
          code = r.code;
          codeSource = 'gmail';
          log(ctx, 'info', `已从 Gmail（${r.profile}）读取到验证码`);
        }
      }
      if (!code) {
        await saveScreenshot(page, options, 'outlook-code-missing.png');
        throw new sdk.SkillError(
          'code_read_failed',
          '未能在 Gmail 中读取到验证码；可人工传入 code 参数后重试',
        );
      }

      progress(ctx, 72, '提交验证码');
      await enterCode(ctx, page, code);
      const outcome = await waitBound(ctx, page, options, deadline);
      if (outcome === 'rejected') {
        await saveScreenshot(page, options, 'outlook-code-rejected.png');
        throw new sdk.SkillError('code_rejected', 'Microsoft 拒绝了验证码（可能过期或代码已用过），请重试');
      }
      if (outcome !== 'bound') {
        await saveScreenshot(page, options, 'outlook-bind-unverified.png');
        throw new sdk.SkillError('need_human', '提交验证码后 45 秒内未在安全信息页确认到备用邮箱');
      }
      alreadyBound = true;
      boundThisRun = true;
    }

    let passwordChanged = false;
    if (options.newPassword) {
      passwordChanged = await changePassword(ctx, page, options, deadline);
    }

    progress(ctx, 98, '完成');
    const shot = await saveScreenshot(page, options, 'outlook-final.png');
    return {
      ...buildResult({
        accountRef: options.accountRef,
        email: options.email,
        backupEmail,
        status: boundThisRun ? 'bound' : 'already_bound',
        alreadyBound: true,
        passwordChanged,
        codeSource,
        dryRun: false,
        nextStep: passwordChanged
          ? '备用邮箱已绑定且密码已修改；请同步更新站点授权信息中的口令'
          : null,
      }),
      screenshot: shot,
    };
  } finally {
    try {
      await handle?.close?.();
    } catch {
      // 关闭失败不影响结果。
    }
  }
}
