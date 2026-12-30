// skill: autopartsforum.post@0.1.1
//
// 在 Auto Parts Forum（www.autopartsforum.com，Invision Community）指定版块发主题帖。
//
// 站点实测（2026-12-30）：
//   - /submit/ 先选版块（隐藏树 [data-action="nodeSelect"][data-id="<forumId>"]）→ Continue；
//     跳转 /forum/<id>-<slug>/?do=add（Create New Topic 表单）；
//   - 标题 #elInput_topic_title；正文是 CKEditor 4（div.cke_wysiwyg_div[contenteditable=true]），
//     隐藏 textarea[name="topic_content"] 只在提交时同步，必须点进编辑器 insertText；
//   - 提交按钮 button[type="submit"] 文案 "Submit Topic"；
//   - Auto Parts Classifieds 页面明确提示「Your content will need to be approved by a moderator」，
//     提交后可能进入审核队列，拿不到公开主题 URL 也不能报失败；
//   - 登录：/login/ 的 input[name="auth"] + input[name="password"]；未登录时可用本机
//     ~/.ops/secrets/sites.json 里 <accountRef> 条目自动登录一次。
//
// dryRun 默认 true：填标题/正文并截图，绝不点击 Submit Topic。
// 错误码：invalid_params / artifact_write_failed / browser_launch_failed /
//         page_load_timeout / account_not_logged_in / option_not_found /
//         selector_timeout / post_failed / need_human。

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ParamError,
  SITE,
  buildResult,
  normalizeParams,
  pickCredentials,
} from './lib.mjs';

export const id = 'autopartsforum.post';
export const version = '0.1.1';

function isAbort(error, sdk) {
  return (typeof sdk?.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try { ctx.log?.(level, message); } catch { /* ignore */ }
}

function progress(ctx, pct, note) {
  try { ctx.progress?.(pct, note); } catch { /* ignore */ }
}

function sleep(ctx, ms) {
  return ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function credentialsFile() {
  const home = process.env.OPS_HOME && process.env.OPS_HOME.trim() !== ''
    ? process.env.OPS_HOME.trim()
    : path.join(os.homedir(), '.ops');
  return path.join(home, 'secrets', 'sites.json');
}

async function loadCredentials(accountRef) {
  try {
    const raw = await fs.readFile(credentialsFile(), 'utf8');
    return pickCredentials(JSON.parse(raw), accountRef);
  } catch {
    return null;
  }
}

async function waitFor(ctx, predicate, timeoutMs, intervalMs = 500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (ctx.signal?.aborted) throw new ctx.sdk.AbortError();
    if (await predicate().catch(() => false)) return true;
    if (Date.now() >= end) return false;
    await sleep(ctx, intervalMs);
  }
}

async function bodyText(page) {
  return page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 4000)).catch(() => '');
}

async function isLoggedIn(page) {
  return page.evaluate(() => Boolean(
    document.querySelector('a[href*="/logout"]')
    || document.querySelector('a[href*="/profile/"]'),
  )).catch(() => false);
}

/** 未登录时用本机保存的站点凭据登录一次；失败只返回原因，不抛出。 */
async function autoLogin(page, ctx, options) {
  const creds = await loadCredentials(options.accountRef);
  if (!creds) return { ok: false, reason: 'no_credentials' };
  log(ctx, 'info', `login state missing; trying stored credentials for ${options.accountRef}`);
  try {
    await ctx.sdk.abortable(page.goto(SITE.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }), ctx.signal);
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { ok: false, reason: 'login_page_failed' };
  }
  await sleep(ctx, 1500);
  if (await isLoggedIn(page)) {
    const logout = await page.locator('a[href*="/logout"]').count().catch(() => 0);
    if (logout > 0) return { ok: true };
  }
  try {
    await page.locator('input[name="auth"]').first().fill(creds.username);
    await page.locator('input[name="password"]').first().fill(creds.password);
    const btn = page.locator('button[type="submit"], input[type="submit"]')
      .filter({ hasText: /Sign In|Sign in|Log In/i }).first();
    if (await btn.count()) await btn.click({ timeout: 10000 });
    else await page.locator('input[name="password"]').first().press('Enter');
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    return { ok: false, reason: 'login_form_failed' };
  }
  const ok = await waitFor(ctx, async () => {
    const hasLogout = await page.locator('a[href*="/logout"]').count().catch(() => 0);
    const pw = await page.locator('input[type="password"]').count().catch(() => 0);
    return hasLogout > 0 || (pw === 0 && !/\/login/i.test(page.url()));
  }, 20000, 600);
  return ok ? { ok: true } : { ok: false, reason: 'login_failed' };
}

async function saveShot(page, artifactDir, name, ctx) {
  if (!artifactDir) return null;
  try {
    await fs.mkdir(artifactDir, { recursive: true });
    await ctx.sdk.abortable(page.screenshot({ path: path.join(artifactDir, name), fullPage: false }), ctx.signal);
    return name;
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    throw new ctx.sdk.SkillError('artifact_write_failed', `截图保存失败：${error?.message ?? error}`);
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

  if (!options.artifactDir) {
    throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required (runner-injected absolute path)');
  }
  try { await fs.mkdir(options.artifactDir, { recursive: true }); } catch (error) {
    throw new sdk.SkillError('artifact_write_failed', `failed to create ${options.artifactDir}: ${error?.message ?? error}`);
  }

  const deadline = Date.now() + options.timeoutMs;
  const profileDir = sdk.ensureProfileDir(options.accountRef);
  let handle = null;
  let launchPromise = null;

  progress(ctx, 10, '启动浏览器');
  launchPromise = sdk.launchChrome({ profileDir, headless: options.headless });
  launchPromise.then((late) => {
    if (ctx.signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
  }, () => {});
  try {
    handle = await sdk.abortable(launchPromise, ctx.signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
  }

  try {
    const page = handle.page ?? handle.context?.pages?.()[0] ?? await sdk.abortable(handle.context.newPage(), ctx.signal);

    async function gotoSubmit() {
      progress(ctx, 20, '打开 Auto Parts Forum 发帖入口');
      try {
        await sdk.abortable(page.goto(SITE.submitUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }), ctx.signal);
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `无法打开 ${SITE.submitUrl}: ${error?.message ?? error}`);
      }
      await sleep(ctx, 2000);
    }

    await gotoSubmit();
    // 未登录：/submit/ 会跳登录或只显示登录表单
    const needLogin = await page.evaluate(() => Boolean(
      document.querySelector('input[type="password"]')
      && !document.querySelector('[data-action="nodeSelect"]'),
    )).catch(() => false);
    if (needLogin || /\/login/i.test(page.url())) {
      const login = await autoLogin(page, ctx, options);
      if (!login.ok) {
        throw new sdk.SkillError(
          'account_not_logged_in',
          `account ${options.accountRef} is not logged in (auto-login: ${login.reason})`,
        );
      }
      await gotoSubmit();
    }

    const ready = await waitFor(ctx, async () => (await page.locator('[data-action="nodeSelect"]').count()) > 0, 15000);
    if (!ready) {
      if (/\/login/i.test(page.url()) || await page.locator('input[type="password"]').count()) {
        throw new sdk.SkillError('account_not_logged_in', `account ${options.accountRef} is not logged in`);
      }
      const body = await bodyText(page);
      throw new sdk.SkillError('selector_timeout', `Auto Parts Forum 发帖入口未加载：${body.slice(0, 200)}`);
    }

    progress(ctx, 35, `选择版块 ${options.forumId}`);
    const selected = await sdk.abortable(page.evaluate((forumId) => {
      const items = [...document.querySelectorAll('[data-action="nodeSelect"]')];
      const el = items.find((x) => x.getAttribute('data-id') === String(forumId));
      const options = items.map((x) => ({
        id: x.getAttribute('data-id'),
        label: (x.innerText || '').trim(),
      }));
      if (!el) return { ok: false, options };
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return { ok: true, label: (el.innerText || '').trim(), options };
    }, options.forumId), ctx.signal);
    if (!selected.ok) {
      throw new sdk.SkillError(
        'option_not_found',
        `版块 ${options.forumId} 不存在（可选：${selected.options.map((x) => `${x.id}=${x.label}`).slice(0, 20).join(' / ')}）`,
      );
    }
    await sleep(ctx, 500);
    const continueBtn = page.locator('button:has-text("Continue"), input[value*="Continue"]').first();
    if (!(await continueBtn.count())) throw new sdk.SkillError('selector_timeout', '未找到 Continue 按钮');
    await ctx.sdk.abortable(continueBtn.click(), ctx.signal);
    const formReady = await waitFor(ctx, async () => (await page.locator('#elInput_topic_title').count()) > 0, 15000);
    if (!formReady) {
      if (/\/login/i.test(page.url())) throw new sdk.SkillError('account_not_logged_in', `account ${options.accountRef} is not logged in`);
      const body = await bodyText(page);
      throw new sdk.SkillError('selector_timeout', `发帖表单未出现：${body.slice(0, 200)}`);
    }
    const moderationExpected = /need to be approved by a moderator/i.test(await bodyText(page));

    progress(ctx, 50, '填写标题与正文');
    await ctx.sdk.abortable(page.locator('#elInput_topic_title').first().fill(options.title), ctx.signal);
    const editor = page.locator('.cke_wysiwyg_div[contenteditable="true"]').first();
    const editorReady = await waitFor(ctx, async () => (await editor.count()) > 0, 15000, 400);
    if (!editorReady) throw new sdk.SkillError('selector_timeout', '未找到 CKEditor 正文编辑区');
    try {
      await ctx.sdk.abortable(editor.click(), ctx.signal);
      // 站点 CKEditor 会恢复上次未提交的草稿；先全选清空再写入，避免旧内容混入。
      const selectAll = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
      await ctx.sdk.abortable(page.keyboard.press(selectAll), ctx.signal);
      await ctx.sdk.abortable(page.keyboard.press('Backspace'), ctx.signal);
      await ctx.sdk.abortable(page.keyboard.insertText(options.body), ctx.signal);
      await sleep(ctx, 400);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('selector_timeout', `正文编辑区不可用：${error?.message ?? error}`);
    }
    const editorText = await editor.innerText().catch(() => '');
    if (!editorText || editorText.trim() === '') {
      throw new sdk.SkillError('selector_timeout', '正文未写入编辑区');
    }

    progress(ctx, 75, '截图预览');
    await saveShot(page, options.artifactDir, 'preview.png', ctx);

    if (options.dryRun) {
      return buildResult({
        status: 'dry_run_ready',
        dryRun: true,
        title: options.title,
        forumId: options.forumId,
        forumNameText: options.forumName,
        moderationPending: moderationExpected,
        nextStep: 'dryRun 已填写标题/正文并截图，未点击 Submit Topic；设置 dryRun=false 才会提交',
      });
    }

    if (Date.now() > deadline) throw new sdk.SkillError('post_failed', 'run timed out before submit; nothing was posted');

    progress(ctx, 85, '提交主题');
    const navPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    let clicked = false;
    try {
      clicked = await ctx.sdk.abortable(page.evaluate(() => {
        const form = document.querySelector('#elInput_topic_title')?.closest('form');
        if (!form) return false;
        const btn = [...form.querySelectorAll('button[type="submit"], input[type="submit"]')]
          .find((b) => /Submit Topic/i.test(b.innerText || b.value || ''));
        if (!btn) return false;
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        return true;
      }), ctx.signal);
    } catch (error) {
      if (isAbort(error, sdk)) {
        throw new sdk.SkillError('need_human', '提交点击被中断，请人工核对主题是否已提交');
      }
      throw new sdk.SkillError('need_human', '提交点击异常，可能已提交；请人工核对');
    }
    if (!clicked) throw new sdk.SkillError('selector_timeout', '未找到 Submit Topic 按钮');
    await navPromise;
    await sleep(ctx, 1500);
    await saveShot(page, options.artifactDir, 'after-submit.png', ctx).catch(() => null);

    const state = await ctx.sdk.abortable(page.evaluate(() => {
      const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
      const formStill = Boolean(document.querySelector('#elInput_topic_title'));
      const errors = [...document.querySelectorAll('.ipsAlert_error, [role="alert"], .error')]
        .map((e) => (e.innerText || '').trim()).filter(Boolean).slice(0, 3);
      const m = location.pathname.match(/^\/topic\/(\d+)-/);
      return {
        url: location.href,
        path: location.pathname,
        topicId: m ? m[1] : null,
        formStill,
        errors,
        bodyText: text.slice(0, 2500),
      };
    }), ctx.signal);

    const moderated = /approved by a moderator|awaiting (?:moderator )?approval|moderation queue|pending approval|will need to be approved/i.test(state.bodyText);
    if (state.topicId && !state.formStill) {
      return buildResult({
        status: moderated ? 'pending_approval' : 'posted',
        dryRun: false,
        title: options.title,
        forumId: options.forumId,
        forumNameText: options.forumName,
        topicId: state.topicId,
        topicUrl: state.url,
        moderationPending: moderated,
        nextStep: moderated ? '主题已提交，等待版主审核后公开' : null,
      });
    }
    if (!state.formStill && moderated) {
      return buildResult({
        status: 'pending_approval',
        dryRun: false,
        title: options.title,
        forumId: options.forumId,
        forumNameText: options.forumName,
        moderationPending: true,
        nextStep: '主题已提交，页面提示需版主审核；可在 My Activity / 版块中确认',
      });
    }
    if (state.formStill && state.errors.length > 0) {
      throw new sdk.SkillError('post_failed', `提交失败：${state.errors.join(' | ').slice(0, 240)}`);
    }
    throw new sdk.SkillError(
      'need_human',
      `已点击 Submit Topic 但无法确认结果（当前 ${state.url}），请人工核对，禁止自动重试以免重复发帖`,
    );
  } finally {
    if (handle) await handle.close?.().catch(() => {});
    else if (launchPromise) Promise.resolve(launchPromise).then((h) => h.close?.()).catch(() => {});
  }
}
