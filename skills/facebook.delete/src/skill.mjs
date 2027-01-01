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
const VERSION = '0.1.11';
const FB_HOSTS = new Set(['facebook.com', 'www.facebook.com']);
const POST_PATH = /^\/(?:permalink|story)\.php$|^\/(?:[^/]+|groups\/[^/]+)\/posts\/|^\/posts\/|^\/share\/p\/|^\/reel\/\d+\/?$/i;
const AUTH_PATH = /^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i;
const TIMEOUT_MIN = 30000;
const TIMEOUT_MAX = 600000;
const TIMEOUT_DEFAULT = 180000;
const DELETE_LABEL = /^(删除帖子|移到回收站|Delete post|Move to trash)$/i;
const CONFIRM_LABEL = /^(删除|移到回收站|Delete|Move to trash)$/i;
const MENU_BUTTON_DIALOG = 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="帖子"], '
  + 'div[role="dialog"] [aria-haspopup="menu"][aria-label*="post" i]';
const MENU_BUTTON = '[aria-haspopup="menu"][aria-label*="帖子"], '
  + '[aria-haspopup="menu"][aria-label*="post" i]';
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
  await sleepAbortable(ctx, 6000);
}

async function findArticle(page, storyId) {
  return page.evaluate((id) => {
    const articles = [...document.querySelectorAll('div[role="article"]')]
      .filter((a) => !(a.parentElement && a.parentElement.closest('div[role="article"]')))
      .filter((a) => (a.innerText || '').trim().length > 10);
    if (!articles.length) return null;
    const score = (a) => {
      let value = 0;
      const html = a.innerHTML || '';
      if (id && html.includes(id)) value += 5;
      if (a.querySelector('[aria-haspopup="menu"][aria-label*="帖子"], [aria-haspopup="menu"][aria-label*="post" i]')) value += 2;
      value += Math.min(2, (a.innerText || '').length / 500);
      return value;
    };
    const best = articles.sort((a, b) => score(b) - score(a))[0];
    return {
      text: (best.innerText || '').replace(/\s+/g, ' ').trim(),
      hasMenu: !!best.querySelector('[aria-haspopup="menu"][aria-label*="帖子"], [aria-haspopup="menu"][aria-label*="post" i]'),
    };
  }, storyId);
}

function storyIdFromUrl(postUrl) {
  const match = /[?&]story_fbid=([^&]+)/.exec(String(postUrl ?? ''))
    || /\/posts\/([^/?#]+)/.exec(String(postUrl ?? ''))
    || /\/reel\/(\d+)/.exec(String(postUrl ?? ''));
  return match ? decodeURIComponent(match[1]) : null;
}

async function findMenuButton(page, storyId) {
  const handle = await page.evaluateHandle((id) => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const isPostMenu = (el) => {
      const label = el.getAttribute('aria-label') || '';
      return el.getAttribute('aria-haspopup') === 'menu' && /帖子|post/i.test(label) && visible(el);
    };
    const dialogs = [...document.querySelectorAll('div[role="dialog"]')].filter(visible);
    if (id) {
      const exact = dialogs.filter((d) => (d.innerHTML || '').includes(id)).reverse();
      for (const d of exact) {
        const menu = [...d.querySelectorAll('[aria-haspopup="menu"]')].find(isPostMenu);
        if (menu) return menu;
      }
    }
    const postDialogs = dialogs.filter((d) => /的帖子|'s post/.test(d.innerText || '')).reverse();
    for (const d of postDialogs) {
      const menu = [...d.querySelectorAll('[aria-haspopup="menu"]')].find(isPostMenu);
      if (menu) return menu;
    }
    return [...document.querySelectorAll('[aria-haspopup="menu"]')].find(isPostMenu) || null;
  }, storyId);
  const element = handle.asElement();
  return element || null;
}

async function openDeleteMenu(page, ctx, storyId) {
  const button = await findMenuButton(page, storyId);
  if (!button) return { found: false, menu: '', label: null };
  const label = await button.getAttribute('aria-label').catch(() => null);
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
  return { found: true, menu, label };
}

async function currentPersonalName(page, ctx) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleepAbortable(ctx, 5000);
      const name = await page.evaluate(() => {
        const labels = [...document.querySelectorAll('[contenteditable="true"], div[role="button"]')]
          .map((el) => (el.getAttribute('aria-label') || el.innerText || '').replace(/\s+/g, ' ').trim());
        for (const text of labels) {
          const match = /^(.{1,40}?)，分享/.exec(text);
          if (match) return match[1];
        }
        return null;
      });
      if (name) return name;
    } catch {
      // retry
    }
    await sleepAbortable(ctx, 2000);
  }
  return null;
}

async function openProfileSwitcher(page, ctx) {
  await page.locator('[aria-label="账户，你的主页"]').first().click({ timeout: 10000 });
  await sleepAbortable(ctx, 2000);
  const seeAll = page.getByText('查看所有主页', { exact: true }).first();
  if (await seeAll.count().catch(() => 0)) {
    await seeAll.click({ timeout: 8000 }).catch(() => {});
    await sleepAbortable(ctx, 2500);
  }
  return page.locator('div[role="dialog"]').last();
}

async function switchProfileByName(page, ctx, name) {
  if (!name) return false;
  await page.locator('[aria-label="账户，你的主页"]').first().click({ timeout: 10000 }).catch(() => {});
  await sleepAbortable(ctx, 2000);
  const direct = page.locator(`div[role="button"][aria-label*="切换到${name}"]`).first();
  if (await direct.count().catch(() => 0)) {
    await direct.click({ timeout: 8000 }).catch(() => {});
    await page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {});
    await sleepAbortable(ctx, 6000);
    const confirm = page.locator('div[role="dialog"] div[role="button"]:has-text("切换"), div[role="dialog"] button:has-text("切换")').first();
    if (await confirm.count().catch(() => 0)) {
      await confirm.click({ timeout: 8000 }).catch(() => {});
      await sleepAbortable(ctx, 7000);
    }
    return true;
  }
  let item = null;
  for (let attempt = 0; attempt < 2 && !item; attempt += 1) {
    const dialog = await openProfileSwitcher(page, ctx);
    for (let wait = 0; wait < 10; wait += 1) {
      const byLabel = dialog.locator(`div[role="button"][aria-label*="${name}"]`).first();
      if (await byLabel.count().catch(() => 0)) { item = byLabel; break; }
      const byText = dialog.locator('div[role="button"]').filter({ hasText: name }).first();
      if (await byText.count().catch(() => 0)) { item = byText; break; }
      await sleepAbortable(ctx, 700);
    }
    if (!item) {
      await page.keyboard.press('Escape').catch(() => {});
      await sleepAbortable(ctx, 1200);
    }
  }
  if (!item) return false;
  await item.click({ timeout: 8000 }).catch(() => {});
  await page.waitForLoadState('domcontentloaded', { timeout: 45000 }).catch(() => {});
  await sleepAbortable(ctx, 6000);
  const confirm = page.locator('div[role="dialog"] div[role="button"]:has-text("切换"), div[role="dialog"] button:has-text("切换")').first();
  if (await confirm.count().catch(() => 0)) {
    await confirm.click({ timeout: 8000 }).catch(() => {});
    await sleepAbortable(ctx, 7000);
  }
  return true;
}

function pageNameFromLabel(label) {
  const match = /可对(.+?)的这篇帖子执行的操作/.exec(String(label ?? ''));
  return match ? match[1].trim() : null;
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

async function verifyGone(page, ctx, deadline, beforeText) {
  await sleepAbortable(ctx, 1500);
  await gotoPost(page, ctx, page.url(), deadline);
  await sleepAbortable(ctx, 3000);
  const text = await bodyText(page, ctx);
  if (UNAVAILABLE.test(text)) return true;
  const snippet = beforeText.replace(/\s+/g, ' ').trim().slice(0, 40);
  const article = await findArticle(page, null);
  return !snippet || !article || !article.text.includes(snippet);
}


async function deleteReelFlow(page, ctx, opts, deadline) {
  await gotoPost(page, ctx, opts.postUrl, deadline);
  let text = await bodyText(page, ctx);
  if (UNAVAILABLE.test(text)) {
    return { status: 'already_gone', deleted: true, verified: true, targetType: 'reel' };
  }
  const selectors = [
    '[aria-haspopup="menu"][aria-label*="Reel" i]',
    '[aria-haspopup="menu"][aria-label*="短视频"]',
    'div[role="button"][aria-label="更多选项"]',
    'div[role="button"][aria-label="More options"]',
    '[aria-haspopup="menu"][aria-label*="更多"]',
    '[aria-haspopup="menu"][aria-label*="More" i]',
  ];
  let button = null;
  for (let i = 0; i < 20 && !button; i += 1) {
    for (const sel of selectors) {
      const loc = page.locator(sel).last();
      if (await loc.count().catch(() => 0) > 0 && await loc.isVisible().catch(() => false)) { button = loc; break; }
    }
    if (!button) await sleepAbortable(ctx, 700);
  }
  if (!button) {
    const diag = await page.evaluate(() => [...document.querySelectorAll('[aria-haspopup="menu"]')]
      .map((el) => el.getAttribute('aria-label') || el.innerText || '').filter(Boolean).slice(0, 30)).catch(() => []);
    return { status: 'failed', errorCode: 'delete_entry_not_found', targetType: 'reel', message: `Reel 页面没有找到操作菜单；候选=${JSON.stringify(diag)}` };
  }
  await ctx.sdk.abortable(button.click({ timeout: 15000 }), ctx.signal);
  await sleepAbortable(ctx, 1600);
  let items = [];
  for (let i = 0; i < 10; i += 1) {
    const menu = await ctx.sdk.abortable(page.evaluate(() => [...document.querySelectorAll('div[role="menu"], [role="menuitem"]')]
      .map((m) => (m.innerText || '').trim()).filter(Boolean).join('\n')), ctx.signal).catch(() => '');
    items = menu.split('\n').map((x) => x.trim()).filter(Boolean);
    if (items.length) break;
    await sleepAbortable(ctx, 500);
  }
  if (opts.dryRun) {
    await page.keyboard.press('Escape').catch(() => {});
    return { status: 'dry_run', deleted: false, verified: false, targetType: 'reel', message: `Reel 菜单项: ${JSON.stringify(items.slice(0, 20))}` };
  }
  const action = items.find((x) => /^(删除|删除短视频|删除 Reel|移到回收站|Delete|Delete reel|Move to trash)$/i.test(x))
    || items.find((x) => /删除|Delete|Move to trash/i.test(x));
  if (!action) {
    await page.keyboard.press('Escape').catch(() => {});
    return { status: 'failed', errorCode: 'delete_entry_not_found', targetType: 'reel', message: `Reel 菜单里没有删除项: ${JSON.stringify(items.slice(0, 20))}` };
  }
  await page.getByRole('menuitem', { name: new RegExp(`^${action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first().click({ timeout: 15000 }).catch(async () => {
    await page.getByText(action, { exact: true }).last().click({ timeout: 15000 });
  });
  await sleepAbortable(ctx, 2000);
  for (const label of [/^(删除|删除短视频|Delete|Delete reel)$/i, /^(删除|Delete)$/i]) {
    const confirm = page.locator('div[role="dialog"] button, div[role="dialog"] div[role="button"]').filter({ hasText: label }).first();
    if (await confirm.count().catch(() => 0)) {
      await confirm.click({ timeout: 10000 }).catch(() => {});
      await sleepAbortable(ctx, 4000);
      break;
    }
  }
  await gotoPost(page, ctx, opts.postUrl, deadline).catch(() => {});
  await sleepAbortable(ctx, 2500);
  text = await bodyText(page, ctx);
  const gone = UNAVAILABLE.test(text) || /reels?\/create|profile\.php/i.test(page.url());
  return { status: gone ? 'deleted' : 'need_human', deleted: gone, verified: gone, targetType: 'reel', message: gone ? 'Reel 已删除' : `删除后页面状态未能确认（${page.url()}）` };
}

async function deleteFlow(page, ctx, opts, deadline) {
  if (/^\/reel\/\d+\/?$/i.test(new URL(opts.postUrl).pathname)) {
    return deleteReelFlow(page, ctx, opts, deadline);
  }
  await gotoPost(page, ctx, opts.postUrl, deadline);
  // The post modal can take a while after domcontentloaded. Anchor on its
  // visible "actions for this post" menu instead of guessing from feed text.
  let menuButton = null;
  for (let i = 0; i < 22; i += 1) {
    menuButton = await findMenuButton(page, storyIdFromUrl(opts.postUrl));
    if (menuButton) break;
    await sleepAbortable(ctx, 700);
  }
  const text = await bodyText(page, ctx);
  if (!menuButton && UNAVAILABLE.test(text)) {
    return { status: 'already_gone', deleted: true, verified: true, targetType: 'unknown' };
  }
  let article = null;
  if (menuButton) {
    const articleText = await menuButton.evaluate((el) => {
      const box = el.closest('div[role="article"]');
      return box ? (box.innerText || '').replace(/\s+/g, ' ').trim() : null;
    }).catch(() => null);
    if (articleText) article = { text: articleText, hasMenu: true };
  }
  if (!article) article = await findArticle(page, storyIdFromUrl(opts.postUrl));
  if (!article) {
    return {
      status: 'failed',
      errorCode: 'post_not_found',
      deleted: false,
      verified: false,
      targetType: 'unknown',
      message: '页面上找不到帖子内容（可能加载失败或账号无权查看），未按已删除处理',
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
    const menu = await openDeleteMenu(page, ctx, storyIdFromUrl(opts.postUrl));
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
  const menu = await openDeleteMenu(page, ctx, storyIdFromUrl(opts.postUrl));
  const items = menu.menu.split('\n').map((s) => s.trim()).filter(Boolean);
  const action = items.find((item) => DELETE_LABEL.test(item));
  if (!action) {
    if (items.some((item) => /管理帖子|Manage post/i.test(item))) {
      // A page post viewed as the personal profile only offers "manage in
      // Business Suite". Switching into the page identity exposes the normal
      // "Delete post" action, which is the reliable path.
      const pageName = pageNameFromLabel(menu.label)
        || (article.text.match(/^(.{1,40}?)\s*的帖子/) || [])[1]?.trim()
        || null;
      const personalName = await currentPersonalName(page, ctx);
      log(ctx, 'info', `page post branch: page=${pageName} personal=${personalName}`);
      await page.keyboard.press('Escape').catch(() => {});
      if (pageName && personalName) {
        const switched = await switchProfileByName(page, ctx, pageName).catch(() => false);
        log(ctx, 'info', `switched to page: ${switched}`);
        if (switched) {
          await gotoPost(page, ctx, opts.postUrl, deadline);
          const pageArticle = await findArticle(page, storyIdFromUrl(opts.postUrl));
          const pageMenu = await openDeleteMenu(page, ctx, storyIdFromUrl(opts.postUrl));
          const pageItems = pageMenu.menu.split('\n').map((s) => s.trim()).filter(Boolean);
          log(ctx, 'info', `page menu after switch: ${JSON.stringify(pageItems.slice(0, 10))}`);
          const pageAction = pageItems.find((item) => DELETE_LABEL.test(item));
          if (pageAction) {
            const escaped = pageAction.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pageItem = page.getByRole('menuitem', { name: new RegExp(`^${escaped}$`) }).first();
            await pageItem.click({ timeout: 15000 });
            await sleepAbortable(ctx, 2000);
            const pageConfirm = page.getByRole('dialog').getByRole('button', { name: CONFIRM_LABEL });
            if (await pageConfirm.count()) {
              await pageConfirm.first().click({ timeout: 15000 });
              await sleepAbortable(ctx, 3000);
            }
            const verified = await verifyGone(page, ctx, deadline, pageArticle?.text ?? article.text);
            await switchProfileByName(page, ctx, personalName).catch(() => {});
            return verified
              ? { status: 'deleted', deleted: true, verified: true, targetType: 'page' }
              : {
                status: 'failed',
                errorCode: 'delete_unverified',
                deleted: false,
                verified: false,
                targetType: 'page',
                message: '已点击删除，但重新打开帖子仍能看到内容；请人工核对',
              };
          }
          log(ctx, 'warn', 'no delete action as page; falling back');
          await switchProfileByName(page, ctx, personalName).catch(() => {});
        }
      }
      // Last resort: Meta Business Suite content list.
      await gotoPost(page, ctx, opts.postUrl, deadline);
      const bsArticle = await findArticle(page, storyIdFromUrl(opts.postUrl));
      const bsMenu = await openDeleteMenu(page, ctx, storyIdFromUrl(opts.postUrl));
      if (bsArticle && /管理帖子|Manage post/i.test(bsMenu.menu)) {
        const postId = await numericPostID(page);
        const outcome = await deletePageViaBusinessSuite(page, ctx, bsArticle.text, postId);
        if (outcome.status === 'deleted') {
          const verified = await verifyGone(page, ctx, deadline, bsArticle.text);
          return { ...outcome, verified, deleted: verified };
        }
        return outcome;
      }
      return {
        status: 'failed',
        errorCode: 'delete_entry_not_found',
        deleted: false,
        verified: false,
        targetType: 'page',
        message: '主页帖子需要切换主页身份后删除，自动切换失败',
      };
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
