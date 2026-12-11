// skill: account.check@0.1.0
//
// 用账号的持久 Chrome profile 打开站点，只读判断「当前登录的是谁」：
//   - 不输入、不读取、不回传任何用户名 / 密码 / cookie 值；
//   - 登录墙、checkpoint、Cloudflare 挑战都返回 loggedIn=false（不是 need_human）；
//   - 不点击、不提交、不滚动。
//
// 登录态判定见 params.mjs 的 classifyAccountState（页头退出/账号链接 + cookie 存在性）。

import {
  ParamError,
  buildAccountResult,
  classifyAccountState,
  normalizeParams,
} from './params.mjs';

export const id = 'account.check';
export const version = '0.1.0';

const NAV_TIMEOUT_CAP_MS = 20000;
const SETTLE_MS = 800;

function toSkillError(error, sdk) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  return error;
}

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // 进度上报失败不影响主流程。
  }
}

function timeoutFor(deadline, cap = NAV_TIMEOUT_CAP_MS) {
  return Math.max(1000, Math.min(deadline - Date.now(), cap));
}

async function launchBrowser(ctx, profileDir) {
  const { sdk, signal } = ctx;
  let handle = null;
  const launch = sdk.launchChrome({ profileDir, headless: true }).then((late) => {
    handle = late;
    if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
    return late;
  });
  try {
    return await sdk.abortable(launch, signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to launch Chrome: ${error?.message ?? error}`,
    );
  }
}

async function navigate(page, url, ctx, deadline) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutFor(deadline) }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError(
      'page_load_timeout',
      `failed to open ${url}: ${error?.message ?? error}`,
    );
  }
}

/**
 * 页面上下文里执行的只读快照。会被 Playwright 序列化注入，
 * 不能引用模块作用域里的任何变量。
 */
function readAccountState() {
  const clean = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

  let path = '';
  try {
    path = location.pathname.toLowerCase();
  } catch {
    path = '';
  }
  const title = (document.title || '').toLowerCase();
  const bodyText = (document.body?.innerText || '').slice(0, 2000).toLowerCase();

  const challenge =
    /just a moment|checking your browser|attention required|verify you are human|正在进行安全验证|请稍候|请稍等/.test(title) ||
    /checking your browser|verify you are human|正在进行安全验证|请稍候/.test(bodyText);

  const wallPath = /^\/(?:login|signin|sign-in|auth|checkpoint|two_step_verification|verify)(?:[/?#]|$)/.test(path);
  const passwordInput = Boolean(
    document.querySelector('input[type="password"], input[name="pass"], input[name="password"]'),
  );
  const loginForm = passwordInput && Boolean(document.querySelector('form'));
  const loginWall = loginForm || wallPath;

  const headerEl = document.querySelector('header, [role="banner"], nav, #membar, #header');
  const hasHeader = Boolean(headerEl);
  const anchors = headerEl ? [...headerEl.querySelectorAll('a[href]')] : [];
  const textOf = (anchor) => clean(
    anchor.getAttribute('aria-label') || anchor.getAttribute('title') || anchor.textContent,
  );
  const hrefOf = (anchor) => anchor.getAttribute('href') || '';

  const logoutLink = anchors.some((anchor) => (
    /log\s*out|sign\s*out|退出|注销|déconnexion|cerrar sesión|выход/i.test(textOf(anchor))
    || /(?:^|\/)(?:logout|signout|sign-out|exit)(?:[/?#]|$)/i.test(hrefOf(anchor))
  ));

  const genericLabel = /^(?:login|log in|sign in|sign up|register|join|logout|log out|menu|home|settings|help|search|profile|my profile|account|my account|dashboard)$/i;
  let accountLabel = null;
  for (const anchor of anchors) {
    const text = textOf(anchor);
    const href = hrefOf(anchor);
    if (!text || text.length > 64 || genericLabel.test(text)) continue;
    if (/(?:^|\/)(?:login|logout|register|signup|sign-in|sign-out)(?:[/?#]|$)/i.test(href)) continue;
    if (!/(?:^|\/)(?:profile|account|me|user|users|u)(?:[/?#]|$)/i.test(href)) continue;
    if (/log\s*out|sign\s*out|login|register/i.test(text)) continue;
    accountLabel = text;
    break;
  }

  if (!accountLabel) {
    const node = document.querySelector('[data-username], [data-user-name], [data-account-name]');
    if (node) {
      accountLabel = clean(
        node.getAttribute('data-username')
        || node.getAttribute('data-user-name')
        || node.getAttribute('data-account-name'),
      ) || null;
    }
  }

  return { challenge, loginWall, loginForm, logoutLink, accountLabel, hasHeader };
}

/**
 * @param {{params: object, ctx: {signal: AbortSignal, log: Function, progress: Function,
 *   sdk: object}}} input
 */
export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;

  let options;
  try {
    options = normalizeParams(params);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  let site;
  try {
    site = await sdk.abortable(sdk.assertPublicHttpUrl(options.siteUrl), signal);
  } catch (error) {
    throw toSkillError(error, sdk);
  }

  const profileDir = options.profileDir ?? sdk.ensureProfileDir(options.accountRef);
  const deadline = Date.now() + options.timeoutMs;
  let handle = null;

  try {
    progress(ctx, 10, 'launching browser');
    log(ctx, 'info', `opening ${site.href} with profile ${options.accountRef}`);

    handle = await launchBrowser(ctx, profileDir);
    const page = handle.page;

    progress(ctx, 35, 'opening site');
    await navigate(page, site.href, ctx, deadline);
    await sdk.abortable(sdk.sleep(SETTLE_MS), signal);

    let state;
    try {
      state = await sdk.abortable(page.evaluate(readAccountState), signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'page_load_timeout',
        `failed to read login state: ${error?.message ?? error}`,
      );
    }

    // 只看 cookie 是否存在；不记录名称或值。
    let hasCookies = false;
    try {
      const cookies = await sdk.abortable(handle.context.cookies(site.href), signal);
      hasCookies = Array.isArray(cookies) && cookies.length > 0;
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      log(ctx, 'warn', 'failed to inspect cookies; continuing with header heuristic only');
    }

    const verdict = classifyAccountState(state, hasCookies);
    const result = buildAccountResult({
      accountRef: options.accountRef,
      siteUrl: site.href,
      ...verdict,
      checkedAt: new Date().toISOString(),
    });

    log(ctx, 'info', `loggedIn=${result.loggedIn} signal=${result.signal}`);
    progress(ctx, 100, 'done');
    return result;
  } catch (error) {
    throw toSkillError(error, sdk);
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // 关闭失败不影响结果。
      }
    }
  }
}
