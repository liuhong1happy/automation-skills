// skill: jiji.listing_publish@0.1.0
//
// 用 jiji-main 的持久 profile 在 jiji.ng 发布车源：
//   - dryRun 默认 true：只打开表单、填字段、校验回填、截图预览，绝不点提交。
//   - dryRun=false 才提交；提交后必须回查详情页/我的车源列表拿到 listingUrl。
//     拿不到确认时抛 need_human（不能报 failed，否则服务端会自动重试造成重复发布）。
//   - 图片下载失败只跳过并计数，不阻断发布。
//
// 错误码：invalid_params（参数不合法）/ artifact_write_failed /
//         account_not_logged_in / selector_timeout / publish_failed（提交前失败）/
//         browser_launch_failed / need_human（已提交但无法确认结果）。

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  ParamError,
  SITE_ORIGIN,
  buildPublishResult,
  isAllowedJijiHost,
  normalizeParams,
} from './lib.mjs';

export const id = 'jiji.listing_publish';
export const version = '0.1.0';

const NAV_TIMEOUT_MAX = 45000;
const CONFIRM_TIMEOUT_MAX = 30000;
const IMAGE_TOTAL_BYTES = 60 * 1024 * 1024;

// Jiji 的发布入口在不同版本里叫 /post-ad 或 /sell；逐个尝试。
const POST_AD_URLS = Object.freeze([
  `${SITE_ORIGIN}/post-ad`,
  'https://www.jiji.ng/post-ad',
  `${SITE_ORIGIN}/sell`,
]);

const MY_ADS_URLS = Object.freeze([
  `${SITE_ORIGIN}/my-ads`,
  'https://www.jiji.ng/my-ads',
]);

function isAbortError(sdk, error) {
  return (typeof sdk.AbortError === 'function' && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function asSkillError(sdk, error, fallbackCode = 'publish_failed', submitted = false) {
  if (error instanceof ParamError) return new sdk.SkillError(error.code, error.message);
  if (isAbortError(sdk, error)) return error;
  // 提交按钮已经点过：任何无法归类的异常都只能转人工，不能报 failed。
  if (submitted && error?.code !== 'need_human') {
    return new sdk.SkillError('need_human', `已提交但确认过程出错：${error?.message ?? error}`);
  }
  if (error?.name === 'SkillError') return error;
  return new sdk.SkillError(fallbackCode, error?.message ?? String(error));
}

function remainingMs(sdk, deadline) {
  const left = deadline - Date.now();
  if (left <= 0) throw new sdk.SkillError('publish_failed', 'run timed out');
  return left;
}

function progress(ctx, pct, note) {
  try {
    ctx.progress(pct, note);
  } catch {
    // 进度通知失败不影响执行。
  }
}

function isLoginUrl(raw) {
  try {
    return /\/login(?:[/?#]|$)/.test(new URL(raw).pathname);
  } catch {
    return false;
  }
}

function isPostAdUrl(raw) {
  try {
    return /\/(?:post-ad|sell)(?:[/?#]|$)/.test(new URL(raw).pathname.toLowerCase());
  } catch {
    return false;
  }
}

/** 详情页判定：jiji.ng 主机且路径不像发帖/登录页。 */
function isListingUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!isAllowedJijiHost(url.hostname)) return false;
  if (isLoginUrl(raw) || isPostAdUrl(raw)) return false;
  const pathname = url.pathname.toLowerCase();
  return /\/(?:cars|vehicles|ad)\/[^/]+/.test(pathname) || /-\d{5,}\/?$/.test(pathname);
}

async function gotoPage(page, url, sdk, signal, deadline) {
  let response;
  try {
    response = await sdk.abortable(
      page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(sdk, deadline), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('publish_failed', `navigation failed: ${error?.message ?? error}`);
  }
  if (response && typeof response.status === 'function' && response.status() >= 500) {
    throw new sdk.SkillError('publish_failed', `page returned HTTP ${response.status()}: ${url}`);
  }
  return response;
}

async function firstExisting(page, selectors) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    if ((await locator.count()) > 0) return { locator, selector };
  }
  return null;
}

async function hasListingForm(page, sdk, signal) {
  try {
    return await sdk.abortable(page.evaluate(() => Boolean(
      document.querySelector('input[type="file"]')
      || document.querySelector('textarea')
      || document.querySelector('input[name*="price" i], input[inputmode="numeric"], input[type="number"]'),
    )), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    return false;
  }
}

async function openPostAdPage(page, sdk, signal, deadline, accountRef, ctx) {
  let lastError = null;

  for (const url of POST_AD_URLS) {
    try {
      await gotoPage(page, url, sdk, signal, deadline);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      lastError = error;
      continue;
    }
    if (isLoginUrl(page.url())) {
      throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
    }
    if (await hasListingForm(page, sdk, signal)) return;
  }

  // 直接 URL 都不像发布表单时，回首页找 Post Ad 入口。
  try {
    await gotoPage(page, SITE_ORIGIN, sdk, signal, deadline);
    const entry = await firstExisting(page, [
      'a[href*="/post-ad"]',
      'a[href*="/sell"]',
      'a[href*="post-ad"]',
    ]);
    if (entry) {
      await sdk.abortable(entry.locator.click({ timeout: Math.min(remainingMs(sdk, deadline), 15000) }), signal);
      if (isLoginUrl(page.url())) {
        throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
      }
      if (await hasListingForm(page, sdk, signal)) return;
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (error?.code === 'account_not_logged_in') throw error;
    lastError = lastError ?? error;
  }

  throw new sdk.SkillError(
    'selector_timeout',
    `未找到发布车源表单${lastError ? `：${lastError.message ?? lastError}` : ''}`,
  );
}

async function fillTextField(field, value, sdk, signal, deadline, label) {
  if (!field) throw new sdk.SkillError('selector_timeout', `${label} input not found`);
  try {
    await sdk.abortable(field.locator.fill(value, { timeout: remainingMs(sdk, deadline) }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('publish_failed', `failed to fill ${label}: ${error?.message ?? error}`);
  }
}

async function selectCategory(page, category, sdk, signal, deadline, ctx) {
  const categoryField = await firstExisting(page, [
    'select[name*="category" i]',
    'select[name*="subcategory" i]',
  ]);
  if (!categoryField) {
    // 有些版本在进入表单前已通过导航选定类目，这里只记录。
    ctx.log('info', `category select not found, assuming "${category}" is already selected`);
    return;
  }
  const wanted = category === 'cars' ? /cars|vehicles?/i : new RegExp(category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  try {
    await sdk.abortable(categoryField.locator.selectOption({ label: wanted }), signal);
    ctx.log('info', `category selected: ${category}`);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    throw new sdk.SkillError('publish_failed', `failed to select category "${category}": ${error?.message ?? error}`);
  }
}

async function fillLocation(page, location, sdk, signal, deadline, ctx) {
  const field = await firstExisting(page, [
    'select[name*="location" i]',
    'select[name*="state" i]',
    'input[name*="location" i]',
    'input[name*="state" i]',
    'input[placeholder*="location" i]',
    'input[placeholder*="city" i]',
    'input[placeholder*="state" i]',
  ]);
  if (!field) throw new sdk.SkillError('selector_timeout', 'location input not found');

  const tag = await sdk.abortable(field.locator.evaluate((el) => el.tagName.toLowerCase()), signal);
  if (tag === 'select') {
    const escaped = location.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      await sdk.abortable(field.locator.selectOption({ label: new RegExp(escaped, 'i') }), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('publish_failed', `failed to select location "${location}": ${error?.message ?? error}`);
    }
    return;
  }

  await fillTextField(field, location, sdk, signal, deadline, 'location');
  // 自动补全：等一小会儿，有匹配项就点第一条。
  try {
    await sdk.abortable(sdk.sleep(600), signal);
    const option = await firstExisting(page, [
      '[role="option"]',
      '[class*="suggestion" i] li',
      '[class*="autocomplete" i] li',
    ]);
    if (option) {
      const text = (await option.locator.textContent()) || '';
      if (text.toLowerCase().includes(location.toLowerCase())) {
        await sdk.abortable(option.locator.click({ timeout: 5000 }), signal);
      }
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `location suggestion click skipped: ${error?.message ?? error}`);
  }
}

async function attachImages(page, imageFiles, sdk, signal, deadline, ctx) {
  if (imageFiles.length === 0) return 0;

  const inputs = page.locator('input[type="file"]');
  const slots = await inputs.count();
  if (slots === 0) {
    // 用户明确给了图片却找不到上传控件：这是结构/页面问题，不能悄悄少图。
    throw new sdk.SkillError('selector_timeout', 'image upload input not found');
  }

  try {
    await sdk.abortable(
      inputs.first().setInputFiles(imageFiles, { timeout: remainingMs(sdk, deadline) }),
      signal,
    );
    ctx.log('info', `attached ${imageFiles.length} image(s) to first file input`);
    return imageFiles.length;
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `batch file input failed (${error?.message ?? error}); trying one per slot`);
  }

  let attached = 0;
  for (let index = 0; index < imageFiles.length && index < slots; index += 1) {
    try {
      await sdk.abortable(
        inputs.nth(index).setInputFiles(imageFiles[index], { timeout: Math.min(remainingMs(sdk, deadline), 15000) }),
        signal,
      );
      attached += 1;
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      ctx.log('warn', `failed to attach image ${imageFiles[index]}: ${error?.message ?? error}`);
    }
  }
  if (attached === 0) {
    throw new sdk.SkillError('publish_failed', 'failed to attach any image to the upload control');
  }
  return attached;
}

async function fillListingForm(page, normalized, imageFiles, sdk, signal, deadline, ctx) {
  await selectCategory(page, normalized.category, sdk, signal, deadline, ctx);

  const titleField = await firstExisting(page, [
    'input[name="title"]',
    'input[name*="title" i]',
    'input[placeholder*="title" i]',
    'input[aria-label*="title" i]',
  ]);
  await fillTextField(titleField, normalized.title, sdk, signal, deadline, 'title');

  const descriptionField = await firstExisting(page, [
    'textarea[name*="description" i]',
    'textarea[name*="body" i]',
    'textarea[placeholder*="description" i]',
    'textarea',
  ]);
  await fillTextField(descriptionField, normalized.description, sdk, signal, deadline, 'description');

  const priceField = await firstExisting(page, [
    'input[name*="price" i]',
    'input[inputmode="numeric"]',
    'input[type="number"]',
    'input[placeholder*="price" i]',
  ]);
  await fillTextField(priceField, String(normalized.price), sdk, signal, deadline, 'price');

  await fillLocation(page, normalized.location, sdk, signal, deadline, ctx);

  const attached = await attachImages(page, imageFiles, sdk, signal, deadline, ctx);

  // 回填校验：标题/正文/价格必须与参数一致，否则当作 publish_failed（还没提交）。
  try {
    const values = await sdk.abortable(page.evaluate(() => {
      const text = (selector) => document.querySelector(selector)?.value ?? null;
      return {
        title: text('input[name="title"]')
          ?? text('input[name*="title" i]')
          ?? text('input[placeholder*="title" i]'),
        description: text('textarea[name*="description" i]')
          ?? text('textarea[name*="body" i]')
          ?? text('textarea'),
        price: text('input[name*="price" i]')
          ?? text('input[inputmode="numeric"]')
          ?? text('input[type="number"]'),
      };
    }), signal);

    if (values.title !== null && values.title.trim() !== normalized.title) {
      throw new sdk.SkillError('publish_failed', 'title input does not match the parameter after fill');
    }
    if (values.description !== null && values.description.trim() !== normalized.description) {
      throw new sdk.SkillError('publish_failed', 'description input does not match the parameter after fill');
    }
    // 价格框可能自动加千分位/币种前缀，只比较数字本体。
    const digitsOnly = (value) => String(value ?? '').replace(/[^\d.]/g, '').replace(/\.0+$/, '');
    if (values.price !== null && digitsOnly(values.price) !== digitsOnly(normalized.price)) {
      throw new sdk.SkillError('publish_failed', 'price input does not match the parameter after fill');
    }
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    if (error?.code === 'publish_failed') throw error;
    ctx.log('warn', `post-fill verification skipped: ${error?.message ?? error}`);
  }

  return attached;
}

async function findSubmitButton(page) {
  return firstExisting(page, [
    'form button[type="submit"]',
    'form input[type="submit"]',
    'button[type="submit"]',
    '[data-testid*="submit" i]',
    'button:has-text("Post Ad")',
    'button:has-text("Publish")',
  ]);
}

/** 提交后的回查：详情页 URL -> 成功文案 -> 我的车源列表按标题匹配。 */
async function confirmPublished(page, normalized, sdk, signal, deadline, ctx) {
  // 提交后已经不允许再把整次 run 标成 failed：预算耗尽时直接返回 null，
  // 由调用方统一转 need_human。
  const left = deadline - Date.now();
  if (left <= 0) return null;
  const confirmTimeout = Math.min(left, CONFIRM_TIMEOUT_MAX);

  try {
    await sdk.abortable(
      page.waitForURL(
        (url) => !isPostAdUrl(url.href) && !isLoginUrl(url.href),
        { timeout: confirmTimeout },
      ),
      signal,
    );
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    // 超时/跳转异常继续走后面的人工确认路径。
  }

  const current = page.url();
  if (isListingUrl(current)) return current;

  let successText = false;
  try {
    successText = await sdk.abortable(page.evaluate(() => {
      const text = (document.body?.innerText || '').slice(0, 4000).toLowerCase();
      return /(ad|listing).{0,20}(posted|published|created|live)|successfully (posted|published)|thank you for posting/.test(text);
    }), signal);
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
  }
  if (successText && !isPostAdUrl(current)) return current;

  // 回查我的车源列表：按标题前 40 字符找刚发的这条。
  const needle = normalized.title.slice(0, 40).toLowerCase();
  for (const url of MY_ADS_URLS) {
    try {
      await gotoPage(page, url, sdk, signal, deadline);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      continue;
    }
    if (isLoginUrl(page.url())) return null;
    try {
      const href = await sdk.abortable(page.evaluate((expected) => {
        for (const anchor of document.querySelectorAll('a[href]')) {
          const label = (anchor.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (!label.includes(expected)) continue;
          try {
            return new URL(anchor.getAttribute('href'), location.href).href;
          } catch {
            // 忽略非法 href。
          }
        }
        return null;
      }, needle), signal);
      if (href && isListingUrl(href)) return href;
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      ctx.log('warn', `my-ads lookup failed: ${error?.message ?? error}`);
    }
  }

  return null;
}

async function downloadListingImages(normalized, artifactDir, sdk, signal, ctx) {
  if (normalized.imageUrls.length === 0) return { files: [], skipped: 0 };

  const safeUrls = [];
  let skipped = 0;
  for (const url of normalized.imageUrls) {
    try {
      await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
      safeUrls.push(url);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      skipped += 1;
      ctx.log('warn', `skip image (address rejected): ${url}`);
    }
  }
  if (safeUrls.length === 0) return { files: [], skipped };

  const hosts = new Set(safeUrls.map((url) => new URL(url).hostname.toLowerCase()));
  let downloaded;
  try {
    downloaded = await sdk.downloadImages({
      urls: safeUrls,
      artifactDir,
      maxTotalBytes: IMAGE_TOTAL_BYTES,
      signal,
      // 白名单只包含已通过 assertPublicHttpUrl 的图片主机，防止重定向绕过。
      allowedImageHosts: hosts,
      onDownloaded: (entry) => ctx.log('info', `saved ${entry.name} (${entry.bytes} bytes)`),
      onSkipped: (reason, url) => ctx.log('warn', `skip image (${reason}): ${url}`),
    });
  } catch (error) {
    if (isAbortError(sdk, error)) throw error;
    ctx.log('warn', `image download failed, continuing without images: ${error?.message ?? error}`);
    return { files: [], skipped: skipped + safeUrls.length };
  }

  skipped += downloaded.skipped ?? 0;
  const files = (downloaded.images ?? [])
    .map((entry) => (entry?.name ? path.join(artifactDir, entry.name) : null))
    .filter(Boolean);

  ctx.log('info', `images ready: ${files.length}, skipped ${skipped}`);
  return { files, skipped };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  let launcher = null;
  let launchPromise = null;
  let submitted = false;

  try {
    let normalized;
    try {
      normalized = normalizeParams(params);
    } catch (error) {
      throw asSkillError(sdk, error);
    }

    const artifactDir = normalized.artifactDir;
    if (!artifactDir) {
      throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required (runner-injected absolute path)');
    }
    try {
      await fs.mkdir(artifactDir, { recursive: true });
    } catch (error) {
      throw new sdk.SkillError('artifact_write_failed', `failed to create ${artifactDir}: ${error?.message ?? error}`);
    }

    const budget = Number.isFinite(ctx.timeoutMs) && ctx.timeoutMs > 0
      ? Math.min(normalized.timeoutMs, ctx.timeoutMs)
      : normalized.timeoutMs;
    const deadline = Date.now() + budget;

    ctx.log(
      'info',
      `jiji publish start dryRun=${normalized.dryRun} category=${normalized.category} `
        + `location=${normalized.location} images=${normalized.imageUrls.length} vin=${normalized.vin ?? '-'}`,
    );
    progress(ctx, 5, '准备图片');

    const { files: imageFiles, skipped } = await downloadListingImages(normalized, artifactDir, sdk, signal, ctx);
    if (skipped > 0) ctx.log('info', `skipped ${skipped} image(s)`);

    const profileDir = normalized.profileDir ?? sdk.ensureProfileDir(normalized.accountRef);

    progress(ctx, 15, '启动浏览器');
    // 发布要复用已登录的 jiji-main profile，用有头 Chrome，避免与登录态/风控冲突。
    launchPromise = sdk.launchChrome({ profileDir, headless: false });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) late.close().catch(() => {});
      },
      () => {},
    );

    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }

    const page = launcher.page
      ?? launcher.context?.pages?.()[0]
      ?? (await sdk.abortable(launcher.context.newPage(), signal));

    progress(ctx, 25, '打开发布页');
    await openPostAdPage(page, sdk, signal, deadline, normalized.accountRef, ctx);

    if (isLoginUrl(page.url())) {
      throw new sdk.SkillError('account_not_logged_in', `account ${normalized.accountRef} is not logged in`);
    }

    progress(ctx, 45, '填写表单');
    const attached = await fillListingForm(page, normalized, imageFiles, sdk, signal, deadline, ctx);
    ctx.log('info', `form filled: title=${normalized.title.length} desc=${normalized.description.length} images=${attached}`);

    if (normalized.dryRun) {
      progress(ctx, 85, 'dry run 预览');
      const previewPath = path.join(artifactDir, 'preview.png');
      try {
        await sdk.abortable(page.screenshot({ path: previewPath, fullPage: true }), signal);
        ctx.log('info', `dry run complete, preview at ${previewPath}`);
      } catch (error) {
        if (isAbortError(sdk, error)) throw error;
        ctx.log('warn', `preview screenshot failed: ${error?.message ?? error}`);
      }
      progress(ctx, 100, 'dry run 完成');
      // dryRun 绝不能点提交。
      return buildPublishResult(true);
    }

    const submit = await findSubmitButton(page);
    if (!submit) {
      throw new sdk.SkillError('selector_timeout', 'submit button not found');
    }

    progress(ctx, 70, '提交');
    try {
      await sdk.abortable(submit.locator.click({ timeout: remainingMs(sdk, deadline) }), signal);
    } catch (error) {
      if (isAbortError(sdk, error)) throw error;
      // 点击没有成功派发，视为提交前失败（可安全重试）。
      throw new sdk.SkillError('publish_failed', `failed to submit: ${error?.message ?? error}`);
    }
    submitted = true;

    // 从这一刻起提交可能已经发生：拿不到确认只报 need_human，绝不报 failed。
    progress(ctx, 85, '确认发布结果');
    const listingUrl = await confirmPublished(page, normalized, sdk, signal, deadline, ctx);
    if (!listingUrl) {
      throw new sdk.SkillError(
        'need_human',
        '已点击提交但无法确认发布结果（详情页/我的车源列表都没找到），请人工核对 Jiji 账号，避免重复发布',
      );
    }

    ctx.log('info', `published at ${listingUrl}`);
    progress(ctx, 100, '发布成功');
    return buildPublishResult(false, listingUrl);
  } catch (error) {
    throw asSkillError(sdk, error, 'publish_failed', submitted);
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果；sidecar 退出时还会兜底清理。
      }
    }
  }
}
