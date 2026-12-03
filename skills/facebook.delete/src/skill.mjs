// skill: facebook.delete@0.1.0
//
// Delete one Facebook post by permalink with the persistent Chrome profile.
//
// Safety:
//   - dryRun defaults to true: only verify the post exists and the account has
//     a delete entry; nothing is removed.
//   - After clicking delete the result must be verified by re-opening the post.
//     Anything unclear is need_human, never a retryable failure (a retry could
//     delete a different post).
//   - No CAPTCHA/checkpoint bypass, no bulk deletion.

const ID = 'facebook.delete';
const VERSION = '0.1.1';
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com']);
const POST_PATH = /^\/(?:permalink|story)\.php$|^\/(?:[^/]+|groups\/[^/]+)\/posts\/|^\/posts\/|^\/share\/p\//i;
const AUTH_PATH = /^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i;
const TIMEOUT_MIN = 30000;
const TIMEOUT_MAX = 600000;
const TIMEOUT_DEFAULT = 180000;
const DELETE_LABEL = /^(删除帖子|移到回收站|Delete post|Move to trash)$/i;
const CONFIRM_LABEL = /^(删除|移到回收站|Delete|Move to trash)$/i;
const MENU_BUTTON_DIALOG = 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="帖子"], '
  + 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="post" i], '
  + 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="操作"], '
  + 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="Actions" i]';
const MENU_BUTTON = '[aria-haspopup="menu"][aria-label*="帖子"], '
  + '[aria-haspopup="menu"][aria-label*="post" i], '
  + '[aria-haspopup="menu"][aria-label*="操作"], '
  + '[aria-haspopup="menu"][aria-label*="Actions" i]';
const UNAVAILABLE = /此内容目前不可用|内容不可用|content isn.t available|this content isn.t available|页面无法显示/i;

export const id = ID;
export const version = VERSION;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try {
    ctx.log(level, message);
  } catch {
    // logging must never break deletion
  }
}

function progress(ctx, percent, note) {
  try {
    ctx.progress(percent, note);
  } catch {
    // progress is best-effort
  }
}

function validatePostUrl(raw, sdk) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new sdk.SkillError('invalid_params', 'postUrl 不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new sdk.SkillError('invalid_params', 'postUrl 必须是 http(s) 地址');
  }
  if (!FB_HOSTS.has(url.hostname.toLowerCase())) {
    throw new sdk.SkillError('invalid_params', 'postUrl 必须是 facebook.com 的帖子地址');
  }
  if (AUTH_PATH.test(url.pathname)) {
    throw new sdk.SkillError('invalid_params', 'postUrl 指向登录/检查点页面');
  }
  if (!POST_PATH.test(url.pathname) && !/^\/(?:permalink|story)\.php$/.test(url.pathname)) {
    throw new sdk.SkillError('invalid_params', 'postUrl 不是帖子链接（需 permalink.php / posts/）');
  }
  return url.toString();
}

function normalize(params, ctx) {
  const { sdk } = ctx;
  const postUrl = validatePostUrl(params?.postUrl, sdk);
  const dryRun = params?.dryRun !== false;
  const accountRef = String(params?.accountRef ?? 'facebook-main').trim() || 'facebook-main';
  const headless = params?.headless === true;
  let timeoutMs = Number(params?.timeoutMs ?? TIMEOUT_DEFAULT);
  if (!Number.isFinite(timeoutMs)) timeoutMs = TIMEOUT_DEFAULT;
  timeoutMs = Math.max(TIMEOUT_MIN, Math.min(TIMEOUT_MAX, Math.round(timeoutMs)));
  const outer = Number(ctx.timeoutMs);
  if (Number.isFinite(outer) && outer > 0) timeoutMs = Math.min(timeoutMs, outer);
  return { postUrl, dryRun, accountRef, headless, timeoutMs };
}

function sleepAbortable(ctx, ms) {
  return ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

async function bodyText(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(() => document.body.innerText || ''), ctx.signal);
}

async function gotoPost(page, ctx, postUrl, deadline) {
  const timeout = Math.max(5000, Math.min(45000, deadline - Date.now()));
  try {
    await ctx.sdk.abortable(
      page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    if (error?.name === 'TimeoutError') {
      // Facebook keeps connections open; the DOM is usually usable anyway.
      log(ctx, 'warn', `post page did not finish loading: ${error.message}`);
    } else {
      throw new ctx.sdk.SkillError('delete_failed', `打不开帖子地址: ${error?.message ?? error}`);
    }
  }
  const current = page.url();
  if (AUTH_PATH.test(new URL(current).pathname)) {
    throw new ctx.sdk.SkillError('need_human', '打开帖子时落到登录/检查点页面，需要人工登录');
  }
  await sleepAbortable(ctx, 3000);
}

async function findArticle(page) {
  return page.evaluate(() => {
    const scope = document.querySelector('div[role="dialog"]') || document;
    const articles = [...scope.querySelectorAll('div[role="article"]')];
    const top = articles.filter((a) => !(a.parentElement && a.parentElement.closest('div[role="article"]')));
    return top
      .map((a) => ({
        text: (a.innerText || '').replace(/\s+/g, ' ').trim(),
        hasMenu: !!a.querySelector('[aria-haspopup="menu"][aria-label*="帖子"], [aria-haspopup="menu"][aria-label*="post" i]'),
      }))
      .filter((a) => a.text.length > 10)
      .sort((a, b) => Number(b.hasMenu) - Number(a.hasMenu) || b.text.length - a.text.length)[0] ?? null;
  });
}

async function findMenuButton(page) {
  for (const selector of [MENU_BUTTON_DIALOG, MENU_BUTTON]) {
    const locator = page.locator(selector).first();
    if (await locator.count()) return locator;
  }
  return null;
}

async function openDeleteMenu(page, ctx) {
  const button = await findMenuButton(page);
  if (!button) return { found: false, menu: '' };
  await ctx.sdk.abortable(button.click({ timeout: 15000 }), ctx.signal);
  let menu = '';
  for (let i = 0; i < 16; i += 1) {
    await sleepAbortable(ctx, 600);
    menu = await ctx.sdk.abortable(
      page.evaluate(() => [...document.querySelectorAll('div[role="menu"]')]
        .map((m) => (m.innerText || '').trim()).filter(Boolean).join('\n')),
      ctx.signal,
    );
    if (DELETE_LABEL.test(menu.split('\n').map((s) => s.trim()).find((s) => DELETE_LABEL.test(s)) ?? '')
      || /删除帖子|移到回收站|Delete post|Move to trash/i.test(menu)) break;
  }
  return { found: true, menu };
}
async function numericPostID(page) {
  return page.evaluate(() => {
    try {
      const html = document.documentElement.innerHTML;
      const match = html.match(/"storyID":"([A-Za-z0-9+/=]+)"/);
      if (!match) return null;
      const decoded = atob(match[1]);
      const numbers = decoded.match(/\d{10,}/g);
      return numbers ? numbers[numbers.length - 1] : null;
    } catch {
      return null;
    }
  }).catch(() => null);
}

async function deletePageViaBusinessSuite(page, ctx, articleText, postId) {
  const snippet = articleText.replace(/\s+/g, ' ').trim().slice(0, 40);
  const manage = page.getByRole('menuitem', { name: /管理帖子|Manage post/i }).first();
  if (!(await manage.count())) {
    return { status: 'failed', errorCode: 'delete_entry_not_found', message: '主页帖子菜单里没有「管理帖子」' };
  }
  const popupPromise = page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null);
  await manage.click();
  const popup = await popupPromise;
  if (!popup) {
    return { status: 'failed', errorCode: 'business_suite_unavailable', message: '没有打开 Meta Business Suite' };
  }
  try {
    await popup.waitForLoadState('domcontentloaded', { timeout: 60000 }).catch(() => {});
    let found = false;
    for (let i = 0; i < 45; i += 1) {
      const text = await popup.evaluate(() => document.body.innerText || '').catch(() => '');
      if (text.includes(snippet) && (!postId || text.includes(postId))) { found = true; break; }
      await sleepAbortable(ctx, 1000);
    }
    if (!found) {
      return {
        status: 'failed',
        errorCode: 'business_suite_post_not_found',
        message: 'Business Suite 内容列表里找不到这篇帖子',
      };
    }
    const needle = postId || snippet;
    let row = popup.locator('tr, div[role="row"]').filter({ hasText: needle }).first();
    if (!(await row.count())) {
      row = popup.locator('div').filter({ hasText: needle }).last();
    }
    const dropdown = row.getByRole('button', { name: /打开下拉菜单|Open dropdown|更多选项|More options/i }).first();
    const fallback = row.locator('[aria-label*="打开下拉菜单"], [aria-label*="Open dropdown"], [aria-label*="更多"]').first();
    const button = (await dropdown.count()) ? dropdown : fallback;
    if (!(await button.count())) {
      return {
        status: 'failed',
        errorCode: 'business_suite_menu_not_found',
        message: 'Business Suite 帖子上找不到操作菜单',
      };
    }
    await button.click({ timeout: 15000 });
    await sleepAbortable(ctx, 2000);
    const del = popup.getByRole('menuitem', { name: /删除帖子|删除|Delete post|Delete/i }).first();
    if (!(await del.count())) {
      return {
        status: 'failed',
        errorCode: 'business_suite_delete_not_found',
        message: 'Business Suite 菜单里没有删除项',
      };
    }
    await del.click({ timeout: 15000 });
    await sleepAbortable(ctx, 2000);
    const confirm = popup.getByRole('dialog').getByRole('button', { name: /^(删除|Delete)$/i }).first();
    if (await confirm.count()) {
      await confirm.click({ timeout: 15000 });
      await sleepAbortable(ctx, 4000);
    }
    return { status: 'deleted', deleted: true, verified: false, targetType: 'page' };
  } finally {
    await popup.close().catch(() => {});
  }
}

async function verifyGone(page, ctx, deadline, beforeText) {  await sleepAbortable(ctx, 1500);
  await gotoPost(page, ctx, page.url(), deadline);
  await sleepAbortable(ctx, 3000);
  const text = await bodyText(page, ctx);
  if (UNAVAILABLE.test(text)) return true;
  const snippet = beforeText.replace(/\s+/g, ' ').trim().slice(0, 40);
  const article = await findArticle(page);
  return !snippet || !article || !article.text.includes(snippet);
}

async function deleteFlow(page, ctx, opts, deadline) {
  await gotoPost(page, ctx, opts.postUrl, deadline);
  const text = await bodyText(page, ctx);
  if (UNAVAILABLE.test(text)) {
    return { status: 'already_gone', deleted: true, verified: true, targetType: 'unknown' };
  }
  const article = await findArticle(page);
  if (!article) {
    // No story is rendered: the permalink no longer resolves to a post. That
    // is the desired end state for a delete task, not a retryable failure.
    return {
      status: 'already_gone',
      deleted: true,
      verified: true,
      targetType: 'unknown',
      message: '帖子上已不可见，按已删除处理',
    };
  }
  const hasMenu = (await page.locator(MENU_BUTTON_DIALOG).count()) > 0
    || (await page.locator(MENU_BUTTON).count()) > 0;
  const targetType = hasMenu ? 'personal' : (/Business Suite|业务套件/i.test(text) ? 'page' : 'unknown');

  if (opts.dryRun) {
    if (!hasMenu) {
      return {
        status: 'dry_run',
        deleted: false,
        verified: false,
        targetType,
        message: '没有找到帖子操作菜单，真实删除需要人工处理',
      };
    }
    const menu = await openDeleteMenu(page, ctx);
    await page.keyboard.press('Escape').catch(() => {});
    return {
      status: 'dry_run',
      deleted: false,
      verified: false,
      targetType,
      message: menu.found ? '账号有帖子操作菜单' : '没有找到帖子操作菜单，真实删除需要人工处理',
    };
  }

  if (!hasMenu) {
    return {
      status: 'failed',
      errorCode: 'delete_entry_not_found',
      deleted: false,
      verified: false,
      targetType,
      message: /Business Suite|业务套件/i.test(text)
        ? '该帖子要在 Meta Business Suite 删除'
        : '帖子没有可用的删除菜单',
    };
  }
  const menu = await openDeleteMenu(page, ctx);
  const items = menu.menu.split('\n').map((s) => s.trim()).filter(Boolean);
  const action = items.find((item) => DELETE_LABEL.test(item));
  if (!action) {
    if (items.some((item) => /管理帖子|Manage post/i.test(item))) {
      const postId = await numericPostID(page);
      const outcome = await deletePageViaBusinessSuite(page, ctx, article.text, postId);
      if (outcome.status === 'deleted') {
        const verified = await verifyGone(page, ctx, deadline, article.text);
        return { ...outcome, verified, deleted: verified };
      }
      return outcome;
    }
    await page.keyboard.press('Escape').catch(() => {});
    return {
      status: 'failed',
      errorCode: 'delete_entry_not_found',
      deleted: false,
      verified: false,
      targetType,
      message: `操作菜单里没有删除项: ${items.slice(0, 6).join(' / ')}`,
    };
  }
  const item = page.getByRole('menuitem', { name: new RegExp(`^${action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first();
  await ctx.sdk.abortable(item.click({ timeout: 15000 }), ctx.signal);
  await sleepAbortable(ctx, 2000);
  const confirm = page.getByRole('dialog').getByRole('button', { name: CONFIRM_LABEL });
  if (await confirm.count()) {
    await ctx.sdk.abortable(confirm.first().click({ timeout: 15000 }), ctx.signal);
    await sleepAbortable(ctx, 3000);
  } else {
    log(ctx, 'warn', 'delete menu item clicked without a confirmation dialog');
  }
  progress(ctx, 80, 'delete clicked; verifying');
  const verified = await verifyGone(page, ctx, deadline, article.text);
  if (!verified) {
    return {
      status: 'failed',
      errorCode: 'delete_unverified',
      deleted: false,
      verified: false,
      targetType,
      message: '已点击删除，但重新打开帖子仍能看到内容；请人工核对',
    };
  }
  return { status: 'deleted', deleted: true, verified: true, targetType };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  const started = Date.now();
  const opts = normalize(params, ctx);
  const deadline = started + opts.timeoutMs - 5000;

  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir(opts.accountRef);
  } catch (error) {
    throw new sdk.SkillError('browser_launch_failed', `无法准备 profile: ${error?.message ?? error}`);
  }

  let handle = null;
  try {
    progress(ctx, 10, 'launching browser');
    const launch = sdk.launchChrome({ profileDir, headless: opts.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });
    try {
      handle = await sdk.abortable(launch, signal);
    } catch (error) {
      throw new sdk.SkillError('browser_launch_failed', `无法启动 Chrome: ${error?.message ?? error}`);
    }
    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);
    page.setDefaultTimeout(15000);

    log(ctx, 'info', `facebook.delete dryRun=${opts.dryRun}`);
    const outcome = await deleteFlow(page, ctx, opts, deadline);
    if (outcome.status === 'failed' || outcome.status === 'need_human') {
      const code = outcome.errorCode || (outcome.status === 'need_human' ? 'need_human' : 'delete_failed');
      const error = new sdk.SkillError(code, outcome.message || '删帖失败');
      error.result = {
        site: 'facebook.com',
        postUrl: opts.postUrl,
        dryRun: opts.dryRun,
        targetType: outcome.targetType ?? 'unknown',
        deleted: false,
        verified: false,
        status: outcome.status,
        errorCode: code,
        message: outcome.message ?? null,
        warnings: [],
        tookMs: Date.now() - started,
      };
      throw error;
    }
    progress(ctx, 100, outcome.status);
    return {
      site: 'facebook.com',
      postUrl: opts.postUrl,
      dryRun: opts.dryRun,
      targetType: outcome.targetType ?? 'unknown',
      deleted: !!outcome.deleted,
      verified: !!outcome.verified,
      status: outcome.status,
      errorCode: outcome.errorCode ?? null,
      message: outcome.message ?? null,
      warnings: [],
      tookMs: Date.now() - started,
    };
  } finally {
    if (handle?.close) {
      try {
        await handle.close();
      } catch {
        // sidecar also cleans up on exit
      }
    }
  }
}
