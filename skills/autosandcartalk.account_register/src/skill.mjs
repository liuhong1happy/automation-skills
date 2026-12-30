// skill: autosandcartalk.account_register@0.2.0
//
// Autos and Car Talk（www.autosandcartalk.com，XenForo）注册/验证/登录（浏览器自动化）：
//   action=register     打开 /register：字段名是动态 hash，按 autocomplete/type 定位
//                       （用户名 autocomplete=username、邮箱 type=email、必填密码 input[type=password][required]）
//                       勾选 accept 条款，等待 10 秒计时；站点要求 Google reCAPTCHA 人机验证。
//                       autoCaptcha=true（默认）时：skill 自己截取 reCAPTCHA 挑战图，调用
//                       {server}/api/agent/v1/ocr（平台「大模型配置」的 vision provider，DeepSeek/OpenAI 兼容）
//                       识别目标与网格编号，自动点选/提交并处理多轮挑战；OCR 未配置或失败时回退 need_human。
//   action=verify_email 打开邮件里的确认链接（autosandcartalk.com 的 /account-confirmation、/account/confirmation、/register、/confirm 等）
//   action=login        打开 /login 填 login（用户名或邮箱）+ password，检测退出链接/登录态（同样支持 autoCaptcha）
//
// dryRun 默认 true：只检查表单/人机验证状态，不提交、不消耗确认链接。
// 口令与设备 token 不写日志、不返回。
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
import {
  buildOcrRequest,
  parseCaptchaReply,
  parseServerAddress,
} from './captcha.mjs';

export const id = 'autosandcartalk.account_register';
export const version = '0.2.0';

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

async function loadOcrConfig() {
  const opsHome = (process.env.OPS_HOME && process.env.OPS_HOME.trim()) || path.join(os.homedir(), '.ops');
  let cfgText = '';
  let token = '';
  try { cfgText = await readFile(path.join(opsHome, 'config.toml'), 'utf8'); } catch { cfgText = ''; }
  try { token = (await readFile(path.join(opsHome, 'credentials'), 'utf8')).trim(); } catch { token = ''; }
  const server = parseServerAddress(cfgText);
  if (!server || !token) return null;
  return { url: `${server}/api/agent/v1/ocr`, token };
}

async function requestOcr(ctx, pngBuffer) {
  const { sdk, signal } = ctx;
  const cfg = await loadOcrConfig();
  if (!cfg) {
    throw new sdk.SkillError('need_human', 'OCR 识图接口未配置：终端缺少 ~/.ops/config.toml 的 server 或 ~/.ops/credentials 设备 token');
  }
  const body = buildOcrRequest(pngBuffer.toString('base64'), 'image/png');
  const timeout = AbortSignal.timeout(30000);
  const combined = signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    const request = fetch(cfg.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.token}`,
      },
      body: JSON.stringify(body),
      signal: combined,
    });
    res = await (sdk.abortable ? sdk.abortable(request, signal) : request);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('need_human', `OCR 识图接口请求失败：${error?.message ?? error}`);
  }
  const raw = await res.text().catch(() => '');
  let json = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
  if (!res.ok) {
    const message = json?.message || json?.details?.reason || `HTTP ${res.status}`;
    throw new sdk.SkillError('need_human', `OCR 识图接口返回错误：${String(message).slice(0, 220)}`);
  }
  const text = json?.data?.text ?? json?.text ?? '';
  if (typeof text !== 'string' || text.trim() === '') {
    throw new sdk.SkillError('need_human', 'OCR 识图接口没有返回识别内容');
  }
  return text;
}

async function readCaptchaState(page) {
  let anchorFrame = null;
  let gridFrame = null;
  let checked = false;
  let token = '';
  for (const frame of page.frames()) {
    try {
      if (!anchorFrame && (await frame.locator('#recaptcha-anchor').count().catch(() => 0)) > 0) {
        anchorFrame = frame;
        const aria = await frame.locator('#recaptcha-anchor').getAttribute('aria-checked').catch(() => null);
        checked = aria === 'true';
      }
      if (!gridFrame && (await frame.locator('td.rc-imageselect-tile').count().catch(() => 0)) > 0) {
        gridFrame = frame;
      }
      if (anchorFrame && gridFrame) break;
    } catch { /* ignore cross-origin frame race */ }
  }
  try {
    token = (await page.locator('textarea[name="g-recaptcha-response"]').first().inputValue({ timeout: 500 })) || '';
  } catch { token = ''; }
  return { anchorFrame, gridFrame, checked, token: token.trim() };
}

async function clickCaptchaAnchor(ctx, page, anchorFrame) {
  const anchorBox = await anchorFrame.locator('#recaptcha-anchor').boundingBox().catch(() => null);
  if (!anchorBox) return false;
  let frameBox = null;
  try { frameBox = await (await anchorFrame.frameElement()).boundingBox(); } catch { frameBox = null; }
  if (!frameBox) return false;
  await page.mouse.move(frameBox.x + anchorBox.x + anchorBox.width / 2 - 4, frameBox.y + anchorBox.y + anchorBox.height / 2 - 3);
  await sleepAbort(ctx, 150);
  await page.mouse.click(frameBox.x + anchorBox.x + anchorBox.width / 2, frameBox.y + anchorBox.y + anchorBox.height / 2);
  return true;
}

async function waitCaptchaEntry(ctx, page, deadlineMs = 12000) {
  const end = Date.now() + deadlineMs;
  let state = await readCaptchaState(page);
  for (;;) {
    if (state.gridFrame || state.checked || state.token) return state;
    if (Date.now() >= end) return state;
    await sleepAbort(ctx, 500);
    state = await readCaptchaState(page);
  }
}

/**
 * 用服务端 OCR 接口自动完成 Google reCAPTCHA。
 * 返回 { solved, rounds, reason? }；不抛普通业务错（OCR 接口失败会抛 need_human）。
 */
async function solveRecaptcha(ctx, page, options, artifactDir) {
  const { sdk } = ctx;
  if (!options.autoCaptcha) {
    throw new sdk.SkillError('need_human', 'Autos and Car Talk 需要 Google reCAPTCHA 人机验证（autoCaptcha=false 时需人工在有头 Chrome 完成）');
  }
  const maxRounds = 5;
  let state = await readCaptchaState(page);
  // 遇到只有复选框（未出挑战）时点击一次
  if (!state.gridFrame && !state.checked && !state.token && state.anchorFrame) {
    const clicked = await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => false);
    if (!clicked) throw new sdk.SkillError('need_human', 'reCAPTCHA 复选框不可见，无法自动点击');
    state = await waitCaptchaEntry(ctx, page, 12000);
  }
  if (state.token) return { solved: true, rounds: 0 };

  for (let round = 1; round <= maxRounds; round += 1) {
    if (!state.gridFrame) {
      if (state.checked || state.token) return { solved: true, rounds: round - 1 };
      // 可能是挑战加载慢或过期后需要重新勾选
      if (state.anchorFrame) {
        await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => {});
        state = await waitCaptchaEntry(ctx, page, 8000);
        if (state.token) return { solved: true, rounds: round - 1 };
        if (!state.gridFrame) continue;
      } else {
        await sleepAbort(ctx, 1200);
        state = await readCaptchaState(page);
        if (state.token) return { solved: true, rounds: round - 1 };
        if (!state.gridFrame) continue;
      }
    }

    // 动态网格可能分批加载（先 6 格后补第 3 行），等所有 tile 稳定后再截图
    await sleepAbort(ctx, round === 1 ? 2200 : 1600);
    state = await readCaptchaState(page);
    if (!state.gridFrame) continue;

    const tiles = state.gridFrame.locator('td.rc-imageselect-tile');
    const tileCount = await tiles.count().catch(() => 0);
    if (tileCount <= 0) continue;
    let frameBox = null;
    try { frameBox = await (await state.gridFrame.frameElement()).boundingBox(); } catch { frameBox = null; }
    if (!frameBox) throw new sdk.SkillError('need_human', 'reCAPTCHA 挑战框位置不可读，无法自动完成');
    const clip = {
      x: Math.max(0, Math.floor(frameBox.x)),
      y: Math.max(0, Math.floor(frameBox.y)),
      width: Math.max(1, Math.ceil(frameBox.width)),
      height: Math.max(1, Math.ceil(frameBox.height)),
    };
    let png;
    try {
      if (artifactDir) {
        png = await page.screenshot({ path: path.join(artifactDir, `autosandcartalk-captcha-round${round}.png`), clip, fullPage: false });
      } else {
        png = await page.screenshot({ clip, fullPage: false });
      }
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('need_human', `reCAPTCHA 截图失败：${error?.message ?? error}`);
    }
    const rawText = await requestOcr(ctx, png);
    const parsed = parseCaptchaReply(rawText, tileCount);
    if (!parsed) {
      throw new sdk.SkillError('need_human', `reCAPTCHA OCR 返回无法解析：${String(rawText).replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    log(ctx, 'info', `reCAPTCHA OCR round=${round} target=${parsed.target} cells=${parsed.cells.join(',')}/${tileCount}`);
    const rects = await tiles.evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }));
    for (const idx of parsed.cells) {
      const rect = rects[idx];
      if (!rect) continue;
      const x = frameBox.x + rect.x;
      const y = frameBox.y + rect.y;
      await page.mouse.move(x - 4, y - 3);
      await page.mouse.click(x, y);
      await sleepAbort(ctx, 320);
    }
    const verify = state.gridFrame.locator('#recaptcha-verify-button');
    const vb = await verify.boundingBox().catch(() => null);
    if (vb) {
      await page.mouse.click(frameBox.x + vb.x + vb.width / 2, frameBox.y + vb.y + vb.height / 2);
    } else if (await verify.count().catch(() => 0)) {
      await verify.click().catch(() => {});
    } else {
      throw new sdk.SkillError('need_human', '未找到 reCAPTCHA 验证按钮，无法自动提交');
    }
    await sleepAbort(ctx, 3200);
    state = await readCaptchaState(page);
    if (state.token) return { solved: true, rounds: round };
    if (!state.gridFrame) {
      // 过渡期：再等 2 秒看 token/anchor 状态
      await sleepAbort(ctx, 1800);
      state = await readCaptchaState(page);
      if (state.token || state.checked) return { solved: true, rounds: round };
      if (!state.gridFrame && state.anchorFrame) {
        await clickCaptchaAnchor(ctx, page, state.anchorFrame).catch(() => {});
        state = await waitCaptchaEntry(ctx, page, 8000);
        if (state.token) return { solved: true, rounds: round };
      }
    }
  }
  return { solved: false, rounds: maxRounds, reason: '超过最大 reCAPTCHA 轮次或验证未通过' };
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
              ? '注册页出现 reCAPTCHA；dryRun=false 时 skill 会截取挑战图调用服务端 OCR 接口自动完成'
              : '设置 dryRun=false 填写并提交注册（若出现 reCAPTCHA 会走服务端 OCR 自动完成，失败返回 need_human）',
          }),
          screenshot: shot,
          captchaVisible: hasCaptcha,
        };
      }
      const uname = page.locator('input[autocomplete="username"][required]').first();
      await uname.fill(options.username);
      await page.locator('input[type="email"][required]').first().fill(options.email);
      await page.locator('input[type="password"][required]').first().fill(password);
      const acc = page.locator('input[name="accept"]').first();
      if (await acc.count() && !(await acc.isChecked().catch(() => false))) await acc.check({ force: true }).catch(() => {});
      // 等 10 秒提交计时
      await sleepAbort(ctx, 11000);
      let preSubmitCaptcha = await readCaptchaState(page);
      if (!preSubmitCaptcha.anchorFrame && !preSubmitCaptcha.gridFrame) {
        await sleepAbort(ctx, 2000);
        preSubmitCaptcha = await readCaptchaState(page);
      }
      if (preSubmitCaptcha.anchorFrame || preSubmitCaptcha.gridFrame) {
        let solved;
        try {
          solved = await solveRecaptcha(ctx, page, options, options.artifactDir);
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          await saveScreenshot(page, options.artifactDir, 'autosandcartalk-captcha-failed.png');
          throw error;
        }
        if (!solved.solved) {
          await saveScreenshot(page, options.artifactDir, 'autosandcartalk-captcha-failed.png');
          throw new sdk.SkillError('need_human', `Autos and Car Talk reCAPTCHA 自动识别未通过：${solved.reason || 'OCR 未选中正确格子'}`);
        }
        log(ctx, 'info', `reCAPTCHA solved via OCR rounds=${solved.rounds}`);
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
    const loginCaptcha = await readCaptchaState(page);
    if (loginCaptcha.anchorFrame || loginCaptcha.gridFrame) {
      const solved = await solveRecaptcha(ctx, page, options, options.artifactDir);
      if (!solved.solved) {
        throw new sdk.SkillError('need_human', `Autos and Car Talk 登录 reCAPTCHA 自动识别未通过：${solved.reason || 'OCR 未选中正确格子'}`);
      }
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
