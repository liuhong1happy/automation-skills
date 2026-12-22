// skill: proton.mail_read@0.1.0
//
// 用持久 Chrome profile（默认 proton-main）的 Proton Mail 网页登录态，只读搜索/读取
// 收件箱邮件，抽取验证码与链接（如 Facebook 注册/重置密码邮件）。
//   - 只读：不发送、不删除、不标记已读、不点击邮件内链接；
//   - 未登录/验证挑战直接抛 need_human，不自动登录、不绕过验证码；
//   - 不读取/回传账号密码或 cookie。
//
// 错误码：invalid_params / browser_launch_failed / page_load_timeout / need_human /
//         selector_timeout / not_logged_in / url_not_allowed。

import {
  MAIL_HOME,
  ParamError,
  buildMailResult,
  extractCodesAndLinks,
  isLoginWall,
  isMailboxUrl,
  normalizeParams,
  parseMailSummary,
} from './lib.mjs';

export const id = 'proton.mail_read';
export const version = '0.1.0';

const SEARCH_SELECTORS = [
  'input[data-testid="search-input"]',
  'input[type="search"]',
  'input[placeholder*="Search" i]',
  'input[placeholder*="搜索"]',
  'input[aria-label*="Search" i]',
  'input[aria-label*="搜索"]',
];

const ITEM_SELECTORS = [
  '[data-testid="message-list-item"]',
  '[data-testid="message-item"]',
  '[data-testid="message-row"]',
  '[data-testid="message-list"] [role="listitem"]',
  '[data-testid="message-list"] li',
  '[role="listitem"]',
];

const BODY_SELECTORS = [
  '[data-testid="message-content"]',
  '[data-testid="message-body"]',
  '[data-testid="message-view"]',
  '.message-detail',
  'article',
  '[role="document"]',
];

const EMPTY_MARKERS = [
  '没有邮件', '暂无邮件', '没有找到', '未找到', 'no messages', 'no results',
  'nothing here', 'aucun message', 'keine nachrichten', 'no se encontraron',
];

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

function remaining(deadline) {
  return Math.max(1000, deadline - Date.now());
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
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError(
      'browser_launch_failed',
      `failed to launch Chrome: ${error?.message ?? error}`,
    );
  }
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

async function pageHasPasswordInput(page) {
  try {
    return (await page.locator('input[type="password"]').count()) > 0;
  } catch {
    return false;
  }
}

async function waitForMailboxOrWall(page, ctx, deadline) {
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    const url = page.url();
    const hasPw = await pageHasPasswordInput(page);
    if (isMailboxUrl(url)) return 'mailbox';
    if (isLoginWall(url, hasPw)) return 'login_wall';
    if (Date.now() >= deadline) return 'timeout';
    await ctx.sdk.abortable(new Promise((r) => setTimeout(r, 700)), ctx.signal);
  }
}

async function runSearch(page, query, ctx, deadline) {
  const box = await firstVisible(page, SEARCH_SELECTORS);
  if (!box) {
    log(ctx, 'warn', '未找到搜索框，改为直接读取当前列表');
    return false;
  }
  await ctx.sdk.abortable(box.click({ timeout: 5000 }).catch(() => {}), ctx.signal);
  await ctx.sdk.abortable(box.fill(query, { timeout: 5000 }), ctx.signal);
  await ctx.sdk.abortable(box.press('Enter'), ctx.signal);
  // 等待搜索结果渲染（Proton 是 SPA）。
  const waitUntil = Math.min(deadline, Date.now() + 6000);
  while (Date.now() < waitUntil) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    await new Promise((r) => setTimeout(r, 400));
  }
  return true;
}

async function findItems(page) {
  for (const selector of ITEM_SELECTORS) {
    const loc = page.locator(selector);
    try {
      const count = await loc.count();
      if (count > 0) return { selector, count, loc };
    } catch {
      // 尝试下一个。
    }
  }
  return { selector: null, count: 0, loc: null };
}

async function readBodyText(page, ctx) {
  const view = await firstVisible(page, BODY_SELECTORS);
  if (view) {
    try {
      const text = await view.innerText({ timeout: 3000 });
      if (text && text.trim()) return text.trim().slice(0, 6000);
    } catch {
      // 继续尝试 iframe。
    }
  }
  // Proton 正文可能在 iframe 内。
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      const body = frame.locator('body');
      if (await body.count()) {
        const text = await body.innerText({ timeout: 2000 });
        if (text && text.trim()) return text.trim().slice(0, 6000);
      }
    } catch {
      // 忽略不可读 frame。
    }
  }
  try {
    return (await page.locator('body').innerText({ timeout: 3000 })).trim().slice(0, 6000);
  } catch {
    return '';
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
  const deadline = Date.now() + options.timeoutMs;
  const profileDir = options.profileDir || sdk.ensureProfileDir(options.accountRef);
  let handle = null;

  try {
    progress(ctx, 5, '启动 Chrome');
    handle = await launchBrowser(ctx, profileDir, options.headless);
    const { page } = handle;

    progress(ctx, 15, '打开 Proton Mail');
    try {
      await sdk.abortable(
        page.goto(MAIL_HOME, { waitUntil: 'domcontentloaded', timeout: Math.min(remaining(deadline), 45000) }),
        signal,
      );
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('page_load_timeout', `failed to open ${MAIL_HOME}: ${error?.message ?? error}`);
    }

    progress(ctx, 30, '检查登录态');
    const state = await waitForMailboxOrWall(page, ctx, Math.min(deadline, Date.now() + 30000));
    if (state === 'login_wall') {
      throw new sdk.SkillError(
        'not_logged_in',
        `Proton 邮箱 profile「${options.accountRef}」未登录或登录已过期；请在终端执行 ops-runner login --account ${options.accountRef} --url ${MAIL_HOME} 人工登录后再运行`,
      );
    }
    if (state === 'timeout') {
      throw new sdk.SkillError(
        'need_human',
        'Proton Mail 页面未进入收件箱（可能需要完成验证码/两步验证），请人工检查终端浏览器',
      );
    }

    if (options.query) {
      progress(ctx, 45, `搜索：${options.query}`);
      await runSearch(page, options.query, ctx, deadline);
    }

    progress(ctx, 60, '读取邮件列表');
    const { loc: items, count } = await findItems(page);
    if (!count) {
      let bodyText = '';
      try {
        bodyText = (await page.locator('body').innerText({ timeout: 3000 })).toLowerCase();
      } catch {
        bodyText = '';
      }
      const empty = EMPTY_MARKERS.some((marker) => bodyText.includes(marker));
      if (empty || !options.query) {
        return buildMailResult({ accountRef: options.accountRef, query: options.query, loggedIn: true, emails: [] });
      }
      throw new sdk.SkillError('selector_timeout', '未找到邮件列表（页面结构可能已改版）');
    }

    const total = Math.min(count, options.maxItems);
    const emails = [];
    for (let i = 0; i < total; i += 1) {
      if (signal?.aborted) throw new sdk.AbortError();
      progress(ctx, 60 + Math.round((i / total) * 35), `读取第 ${i + 1}/${total} 封`);
      let itemText = '';
      try {
        itemText = (await items.nth(i).innerText({ timeout: 3000 })).trim();
      } catch {
        continue;
      }
      let bodyText = '';
      try {
        await sdk.abortable(items.nth(i).click({ timeout: 5000 }), signal);
        await new Promise((r) => setTimeout(r, 1200));
        bodyText = await readBodyText(page, ctx);
      } catch (error) {
        if (isAbort(sdk, error)) throw error;
      }
      const summary = parseMailSummary(itemText);
      const { codes, links } = extractCodesAndLinks(bodyText || itemText);
      emails.push({
        index: i + 1,
        subject: summary.subject,
        from: summary.from,
        date: summary.date,
        snippet: itemText.slice(0, 400),
        ...(options.includeBody ? { bodyText: (bodyText || itemText).slice(0, 4000) } : {}),
        codes,
        links,
      });
    }

    progress(ctx, 98, '汇总结果');
    return buildMailResult({
      accountRef: options.accountRef,
      query: options.query,
      loggedIn: true,
      emails,
    });
  } finally {
    try {
      await handle?.close?.();
    } catch {
      // 忽略关闭错误。
    }
  }
}
