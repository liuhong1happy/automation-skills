// skill: autosandcartalk.post@0.1.0
//
// 在 Autos and Car Talk（XenForo 2）指定品牌子板发布新帖。
// 站点实测（ops/promotion/channels/autosandcartalk.md、ops/tools/pw/act-post-*.mjs）：
//   - 发帖入口：/forums/<slug>.<id>/post-thread；
//   - 标题：input[name="title"]；
//   - 正文：Froala 富文本 div.fr-element[contenteditable="true"]，隐藏字段
//     textarea[name="message_html"] 直接赋值不生效，必须点进编辑器再 insertText；
//   - 附件：唯一 input[type="file"]（multiple），上传完成的行有 data-attachment-id，
//     单图超过约 2MB 会卡住，因此下载后按原文件上传、失败只跳过并计数；
//   - 提交按钮：form 内 button[type="submit"]；页面底部 Google anchor 广告 iframe
//     会遮挡点击，必须用 DOM click()。
//
// 硬要求：
//   - dryRun 默认 true：只填表 + 截图，绝不提交；
//   - 不自动登录：未登录直接 account_not_logged_in；
//   - 提交后最多等 30s，拿不到确认抛 need_human（不报 failed，避免自动重试重复发帖）；
//   - Cloudflare 挑战 >15s 同样 need_human；
//   - 图片下载/上传失败只跳过并计数，不中断发帖；
//   - 任何退出路径都在 finally 里 close 浏览器。
//
// 错误码：invalid_params / url_not_allowed / board_required / account_not_logged_in /
//         browser_launch_failed / page_load_timeout / selector_timeout /
//         post_failed / artifact_write_failed / need_human /
//         rate_limited（发帖页命中限流/维护提示，本次确定未提交，可稍后重试）。
//
// 除 id/version/execute 外导出的纯函数只服务于 test/*.test.mjs（契约 §6），
// 顶层没有任何副作用。

import path from 'node:path';

import { loadSiteCredentials } from './login.mjs';
import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';

const SITE = 'autosandcartalk.com';
const ALLOWED_HOSTS = new Set(['autosandcartalk.com', 'www.autosandcartalk.com']);

const SUBJECT_MAX = 120;
const BODY_MAX = 5000;
const IMAGE_MAX = 4;
// 首页找不到 post-thread 入口时的兜底版块：Car/Vehicle Talk (All makes)。
const DEFAULT_BOARD_URL = 'https://www.autosandcartalk.com/forums/car-vehicle-talk-all-makes.4/post-thread';
const TIMEOUT_MIN = 30000;
const TIMEOUT_MAX = 600000;
const TIMEOUT_DEFAULT = 180000;

const NAV_TIMEOUT_MAX = 60000;
const LIST_WAIT_TIMEOUT_MS = 20000;
const UPLOAD_WAIT_TIMEOUT_MS = 45000;
const CHALLENGE_GRACE_MS = 15000;
// 点击提交后等确认的最长时间；超时按 need_human 交人工，不报失败。
const SUBMIT_CONFIRM_TIMEOUT_MS = 30000;
const MAX_TOTAL_IMAGE_BYTES = 60 * 1024 * 1024;

const CHALLENGE_RE =
  /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;
const THREAD_PATH_RE = /^\/threads\/[^/]+\.\d+\/?$/;

// 站点实测（ops/promotion/channels/autosandcartalk.md）：单个附件超过约 2MB 会停在 0%
// 永远传不完。超过这个大小的图片不再上传，只把地址追加到正文并计数。
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

// XenForo 的限流/过载提示（含中文自动翻译）。命中说明本次一定没发出去，可稍后重试。
const RATE_LIMIT_PATTERNS = [
  /you must wait (?:at least )?\d+ seconds?/i,
  /you (?:have to|need to) wait .{0,40}before (?:posting|submitting)/i,
  /posting (?:too|so) (?:fast|frequently)/i,
  /(?:too many|exceeded (?:the )?)(?: requests| posts| messages)/i,
  /temporarily (?:blocked|restricted|unavailable)/i,
  /(?:server|site) is (?:currently )?(?:too busy|overloaded|under (?:heavy|high) load)/i,
  /(?:down for|under) maintenance|maintenance mode/i,
  /please try again (?:in |after )?(?:a (?:few|short)|later|shortly)/i,
  /请稍后再试/,
  /操作(?:过于|太)频繁/,
  /发帖(?:过于|太)频繁/,
  /服务器(?:繁忙|负载过高)/,
  /网站维护|系统维护/,
];

/**
 * 从页面可见文字里识别限流/过载提示，命中时返回那一行（截断 200 字符）。
 * 纯函数，便于单测。
 * @param {string} text
 * @returns {string | null}
 */
export function matchRateLimitNotice(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  for (const pattern of RATE_LIMIT_PATTERNS) {
    if (!pattern.test(text)) continue;
    const line = text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item !== '' && pattern.test(item));
    return (line ?? text.trim()).slice(0, 200);
  }
  return null;
}

/**
 * 把下载好的图片分成可上传/超限两组。超过 2MB 的图会让 XenForo 附件上传卡死，
 * 直接跳过并把地址退回正文，避免白等 UPLOAD_WAIT_TIMEOUT_MS。
 * 纯函数，便于单测。
 */
export function partitionUploadable(images, maxBytes = MAX_UPLOAD_BYTES) {
  const uploadable = [];
  const oversized = [];
  for (const image of Array.isArray(images) ? images : []) {
    const bytes = Number(image?.bytes);
    if (Number.isFinite(bytes) && bytes > maxBytes) oversized.push(image);
    else uploadable.push(image);
  }
  return { uploadable, oversized };
}

class SkillParamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillParamError';
    this.code = code;
  }
}

function fail(ErrorImpl, code, message) {
  throw new ErrorImpl(code, message);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

/**
 * 只允许 autosandcartalk.com / www.autosandcartalk.com 的 http(s) 绝对地址。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 * @returns {URL}
 */
export function parseBoardUrl(raw, ErrorImpl = SkillParamError) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl is not a valid absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail(ErrorImpl, 'url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  if (url.username !== '' || url.password !== '') {
    fail(ErrorImpl, 'url_not_allowed', 'boardUrl must not contain credentials');
  }
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
    fail(
      ErrorImpl,
      'url_not_allowed',
      `host not allowed: ${url.hostname}（允许：${[...ALLOWED_HOSTS].join(', ')}）`,
    );
  }
  return url;
}

/**
 * 版块页 → 发帖页。支持 /forums/<slug>.<id>/ 与已经带 /post-thread 的地址。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 */
export function derivePostThreadUrl(raw, ErrorImpl = SkillParamError) {
  const url = parseBoardUrl(raw, ErrorImpl);
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/post-thread')) {
    url.pathname = pathname;
    url.search = '';
    url.hash = '';
    return url.href;
  }
  if (!/^\/forums\/[^/]+\.\d+$/.test(pathname)) {
    fail(ErrorImpl, 'board_required', `boardUrl must be a forum board URL (/forums/<slug>.<id>/): ${url.pathname}`);
  }
  url.pathname = `${pathname}/post-thread`;
  url.search = '';
  url.hash = '';
  return url.href;
}

/** 正文 + 未能作为附件上传成功的图片地址（每行一条），纯函数，便于单测。 */
export function buildPostBody(body, imageUrls = []) {
  if (typeof body !== 'string') throw new TypeError('body must be a string');
  const urls = (Array.isArray(imageUrls) ? imageUrls : [])
    .filter((url) => typeof url === 'string' && url.trim() !== '')
    .map((url) => url.trim());
  if (urls.length === 0) return body;
  return `${body.replace(/\s+$/, '')}\n\n${urls.join('\n')}`;
}

/** 输出形状固定为 { site, dryRun, postUrl?, sourceUrl? }；dryRun=true 时不含 postUrl。 */
export function buildPostResult({ dryRun, postUrl = null, sourceUrl = null } = {}) {
  const result = { site: SITE, dryRun: Boolean(dryRun) };
  if (!result.dryRun) {
    if (typeof postUrl !== 'string' || postUrl.trim() === '') {
      throw new TypeError('postUrl is required when dryRun is false');
    }
    result.postUrl = postUrl.trim();
  }
  if (typeof sourceUrl === 'string' && sourceUrl.trim() !== '') {
    result.sourceUrl = sourceUrl.trim();
  }
  return result;
}

function requireText(value, name, max, ErrorImpl) {
  if (typeof value !== 'string') fail(ErrorImpl, 'invalid_params', `${name} is required`);
  if (value.trim() === '') fail(ErrorImpl, 'invalid_params', `${name} must not be blank`);
  if (value.length > max) fail(ErrorImpl, 'invalid_params', `${name} must be 1-${max} characters`);
  return value;
}

function normalizeImageUrls(value, ErrorImpl) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(ErrorImpl, 'invalid_params', 'imageUrls must be an array');
  if (value.length > IMAGE_MAX) {
    fail(ErrorImpl, 'invalid_params', `imageUrls must contain at most ${IMAGE_MAX} items`);
  }
  const urls = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      fail(ErrorImpl, 'invalid_params', 'imageUrls items must be non-empty strings');
    }
    let parsed;
    try {
      parsed = new URL(raw.trim());
    } catch {
      fail(ErrorImpl, 'invalid_params', `imageUrls item is not a valid URL: ${raw}`);
    }
    if (parsed.protocol !== 'https:') {
      fail(ErrorImpl, 'invalid_params', `imageUrls item must be https: ${raw}`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
      fail(ErrorImpl, 'invalid_params', 'imageUrls item must not contain credentials');
    }
    if (!urls.includes(parsed.href)) urls.push(parsed.href);
  }
  return urls;
}

/** sourceUrl 只做记录，不访问；仍要求是 http(s) 绝对地址，避免把 javascript: 之类写进结果。 */
function normalizeSourceUrl(value, ErrorImpl) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    fail(ErrorImpl, 'invalid_params', 'sourceUrl must be a string');
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    fail(ErrorImpl, 'invalid_params', 'sourceUrl must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail(ErrorImpl, 'invalid_params', `sourceUrl must be http(s): ${value}`);
  }
  if (url.username !== '' || url.password !== '') {
    fail(ErrorImpl, 'invalid_params', 'sourceUrl must not contain credentials');
  }
  return url.href;
}

function normalizeAbsoluteDir(value, name, ErrorImpl) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    fail(ErrorImpl, 'invalid_params', `${name} must be an absolute path`);
  }
  return value;
}

/**
 * 参数归一：subject/body 校验边界，imageUrls 只收 https，dryRun 默认 true。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 */
export function normalizeParams(raw, ErrorImpl = SkillParamError) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const subject = requireText(input.subject, 'subject', SUBJECT_MAX, ErrorImpl);
  const body = requireText(input.body, 'body', BODY_MAX, ErrorImpl);

  let boardUrl = null;
  if (input.boardUrl !== undefined && input.boardUrl !== null && input.boardUrl !== '') {
    boardUrl = parseBoardUrl(input.boardUrl, ErrorImpl).href;
  }

  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') {
    fail(ErrorImpl, 'invalid_params', 'dryRun must be a boolean');
  }

  let vin = null;
  if (input.vin !== undefined && input.vin !== null && input.vin !== '') {
    if (typeof input.vin !== 'string' || input.vin.trim() === '' || input.vin.length > 64) {
      fail(ErrorImpl, 'invalid_params', 'vin must be a non-empty string of at most 64 characters');
    }
    vin = input.vin.trim();
  }

  let accountRef = 'autosandcartalk-main';
  if (input.accountRef !== undefined) {
    if (typeof input.accountRef !== 'string' || input.accountRef.trim() === '') {
      fail(ErrorImpl, 'invalid_params', 'accountRef must be a non-empty string');
    }
    accountRef = input.accountRef.trim();
  }

  return {
    subject,
    body,
    boardUrl,
    imageUrls: normalizeImageUrls(input.imageUrls, ErrorImpl),
    dryRun: input.dryRun === undefined ? true : input.dryRun,
    vin,
    sourceUrl: normalizeSourceUrl(input.sourceUrl, ErrorImpl),
    accountRef,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
    artifactDir: normalizeAbsoluteDir(input.artifactDir, 'artifactDir', ErrorImpl),
  };
}

function remainingMs(deadline, ErrorImpl) {
  const left = deadline - Date.now();
  if (left <= 0) fail(ErrorImpl, 'page_load_timeout', 'run timed out');
  return left;
}

function isAbort(error, sdk) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError) || error?.name === 'AbortError';
}

function resolveProfileDir(params, sdk, accountRef) {
  const injected = params?.profileDir;
  if (typeof injected === 'string' && injected.trim() !== '') return injected.trim();
  return sdk.ensureProfileDir(accountRef);
}

async function looksLikeChallenge(page) {
  try {
    const title = await page.title();
    if (CHALLENGE_RE.test(title)) return true;
    return await page.evaluate(() => Boolean(
      document.querySelector('#challenge-form, #cf-challenge-running, .cf-browser-verification'),
    ));
  } catch {
    return false;
  }
}

/** Cloudflare 挑战宽限 CHALLENGE_GRACE_MS；仍不过就 need_human。 */
async function settleChallenge(page, { deadline, signal, sdk, ctx }) {
  const logFn = (level, message) => {
    try {
      if (typeof log === 'function') log(ctx, level, message);
      else if (typeof ctx?.log === 'function') ctx.log(level, message);
    } catch { /* ignore */ }
  };
  await settleCloudflareChallenge({ ...ctx, sdk, signal, log: logFn }, page, {
    deadline,
    firstClickMs: 5000,
    clickWaitMs: 12000,
    finalWaitMs: 8000,
    maxClicks: 3,
  });
}

async function discoverPostThreadUrl(page, sdk, signal) {
  let href = null;
  try {
    href = await sdk.abortable(
      page.evaluate(() => {
        const anchor = document.querySelector('a[href*="post-thread"]');
        return anchor ? anchor.href : null;
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('page_load_timeout', `failed to read homepage links: ${error?.message ?? error}`);
  }
  if (!href) {
    // 首页改版后入口可能消失；用固定的全品牌版块兜底，不再中断发布。
    return DEFAULT_BOARD_URL;
  }
  return derivePostThreadUrl(href, sdk.SkillError);
}

async function readComposerState(page, sdk, signal) {
  try {
    return await sdk.abortable(
      page.evaluate(() => ({
        path: window.location.pathname,
        url: window.location.href,
        composer: Boolean(
          document.querySelector('input[name="title"]')
          && document.querySelector('div.fr-element[contenteditable="true"]'),
        ),
        loggedIn: Boolean(document.querySelector('a[href*="/logout"]')),
        loginForm: Boolean(document.querySelector('input[name="password"]')),
        errors: [...document.querySelectorAll('.blockMessage--error, .formRow .error, .js-error')]
          .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 3),
        bodyText: (document.body?.innerText || '').slice(0, 4000),
      })),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('page_load_timeout', `failed to read composer state: ${error?.message ?? error}`);
  }
}

/** 读页面可见文字并判断限流提示；读不到就当没有。 */
async function readPageNotice(page, sdk, signal) {
  try {
    const text = await sdk.abortable(
      page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)),
      signal,
    );
    return matchRateLimitNotice(text);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    return null;
  }
}

async function fillTitle(page, subject, sdk, signal, deadline) {
  const title = page.locator('input[name="title"]').first();
  try {
    await sdk.abortable(
      title.fill(subject, { timeout: Math.min(remainingMs(deadline, sdk.SkillError), 30000) }),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('selector_timeout', `title field not found: ${error?.message ?? error}`);
  }
}

/**
 * 依次上传附件。失败只跳过并计数，返回成功附件的 sourceUrl 集合，
 * 调用方据此把没传上去的图片地址追加到正文。
 */
async function uploadAttachments(page, files, { sdk, signal, ctx, deadline }) {
  if (files.length === 0) return { attached: new Set(), skipped: 0 };

  const input = page.locator('input[type="file"]').first();
  if ((await sdk.abortable(input.count(), signal)) === 0) {
    ctx.log('warn', 'no file input on composer; skipping all attachments');
    return { attached: new Set(), skipped: files.length };
  }

  try {
    await sdk.abortable(
      input.setInputFiles(files.map((file) => file.path), {
        timeout: Math.min(remainingMs(deadline, sdk.SkillError), 60000),
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    ctx.log('warn', `attachment upload failed, skipping all: ${error?.message ?? error}`);
    return { attached: new Set(), skipped: files.length };
  }

  const wanted = new Map(files.map((file) => [path.basename(file.path), file.sourceUrl]));
  const until = Math.min(deadline, Date.now() + UPLOAD_WAIT_TIMEOUT_MS);
  let attached = new Set();

  while (Date.now() < until) {
    let snapshot;
    try {
      snapshot = await sdk.abortable(
        page.evaluate(() => ({
          names: [...document.querySelectorAll('.js-attachmentFile')]
            .filter((row) => !row.className.includes('Template') && row.dataset.attachmentId)
            .map((row) => (row.innerText || '').replace(/\s+/g, ' ').trim()),
          errors: [...document.querySelectorAll('.js-attachmentError')]
            .map((element) => (element.innerText || '').trim())
            .filter(Boolean),
        })),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      break;
    }

    attached = new Set();
    for (const [name, sourceUrl] of wanted) {
      if (snapshot.names.some((text) => text.includes(name))) attached.add(sourceUrl);
    }
    if (attached.size === files.length) break;
    if (snapshot.errors.length > 0) {
      ctx.log('warn', `attachment errors: ${snapshot.errors.join(' | ')}`);
      break;
    }
    await sdk.abortable(sdk.sleep(2000), signal);
  }

  return { attached, skipped: files.length - attached.size };
}

async function fillBody(page, bodyText, sdk, signal, deadline) {
  const editor = page.locator('div.fr-element[contenteditable="true"]').first();
  try {
    await sdk.abortable(
      editor.click({ timeout: Math.min(remainingMs(deadline, sdk.SkillError), 30000) }),
      signal,
    );
    await sdk.abortable(page.keyboard.insertText(bodyText), signal);
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('selector_timeout', `rich text editor not usable: ${error?.message ?? error}`);
  }

  // Froala 异步把内容同步到隐藏 textarea；给一次短等待再校验，避免误报。
  await sdk.abortable(sdk.sleep(500), signal);
  let state;
  try {
    state = await sdk.abortable(
      page.evaluate(() => ({
        visible: (document.querySelector('div.fr-element')?.innerText || '').trim().length,
        hidden: (document.querySelector('textarea[name="message_html"]')?.value || '').length,
      })),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    throw new sdk.SkillError('post_failed', `failed to verify editor content: ${error?.message ?? error}`);
  }
  if (state.visible === 0 && state.hidden === 0) {
    throw new sdk.SkillError('post_failed', 'body text did not reach the editor');
  }
}

/** 用 DOM click 绕过页面底部 Google anchor 广告 iframe 的遮挡。 */
async function clickSubmit(page, sdk, signal) {
  let clicked;
  try {
    clicked = await sdk.abortable(
      page.evaluate(() => {
        const forms = [...document.querySelectorAll('form')];
        const form = forms.find((candidate) => candidate.querySelector('input[name="title"]')
          || candidate.querySelector('.fr-element'));
        const structural = form?.querySelector('button[type="submit"], input[type="submit"]');
        const buttons = [...document.querySelectorAll('button[type="submit"], input[type="submit"], button')];
        const byText = buttons.find((button) => /^\s*(post thread|create thread|post)\s*$/i
          .test((button.textContent || button.value || '').trim()));
        const button = structural ?? byText;
        if (!button) return false;
        button.scrollIntoView({ block: 'center' });
        button.click();
        return true;
      }),
      signal,
    );
  } catch (error) {
    // evaluate 里的 button.click() 是同步派发的：取消、跳转导致的上下文销毁等异常发生时，
    // 点击可能已经生效。这里无法区分「没点下去」和「点完页面被导航」，一律转人工，
    // 宁可多一次人工复核，也不能报成可重试的失败造成重复发帖。
    if (isAbort(error, sdk)) {
      throw new sdk.SkillError(
        'need_human',
        'submit click was interrupted; verify manually whether the thread was posted',
      );
    }
    throw new sdk.SkillError(
      'need_human',
      `submit click failed but may already have been dispatched; verify manually: ${error?.message ?? error}`,
    );
  }
  if (!clicked) {
    throw new sdk.SkillError('selector_timeout', 'submit button not found');
  }
}

/**
 * 点击提交后的确认：URL 进入 /threads/<slug>.<id>/ 且发帖表单消失才算成功。
 * 从点击那一刻起，任何拿不到确认的情况都抛 need_human（不报 failed）。
 */
async function confirmSubmitted(page, { sdk, signal, deadline }) {
  const confirmBudget = Math.min(
    SUBMIT_CONFIRM_TIMEOUT_MS,
    Math.max(1000, deadline - Date.now()),
  );

  let waitError = null;
  try {
    await sdk.abortable(
      page.waitForURL((url) => THREAD_PATH_RE.test(url.pathname), { timeout: confirmBudget }),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) {
      throw new sdk.SkillError(
        'need_human',
        'post was submitted but confirmation was interrupted (cancel or timeout); verify manually',
      );
    }
    waitError = error;
  }

  let state = null;
  try {
    state = await sdk.abortable(
      page.evaluate(() => ({
        path: window.location.pathname,
        url: window.location.href,
        composer: Boolean(
          document.querySelector('input[name="title"]')
          && document.querySelector('div.fr-element[contenteditable="true"]'),
        ),
        errors: [...document.querySelectorAll('.blockMessage--error, .formRow .error, .js-error')]
          .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 3),
        bodyText: (document.body?.innerText || '').slice(0, 4000),
      })),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) {
      throw new sdk.SkillError(
        'need_human',
        'post was submitted but the result page could not be read; verify manually',
      );
    }
  }

  const notice = matchRateLimitNotice(state?.bodyText ?? '');
  const details = state?.errors?.length ? `; page errors: ${state.errors.join(' | ')}` : '';
  const noticeDetail = notice ? `; page notice: ${notice}` : '';
  const reason = waitError ? `; wait error: ${waitError?.message ?? waitError}` : '';
  if (!state || state.composer || !THREAD_PATH_RE.test(state.path)) {
    throw new sdk.SkillError(
      'need_human',
      `post was submitted but could not be confirmed (still on ${state?.url ?? page.url()})`
        + `${details}${noticeDetail}${reason}`,
    );
  }
  return state.url;
}

export const id = 'autosandcartalk.post';
export const version = '0.1.2';

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, log: Function, progress: Function, sdk: object} }} input
 */

/**
 * 未登录时用本机保存的站点凭据登录一次。
 * 凭据来自 ~/.ops/secrets/sites.json，不打印、不进任务参数。
 */
async function autoLogin(page, { sdk, signal, ctx, deadline }) {
  const creds = loadSiteCredentials('autosandcartalk');
  if (!creds) return { ok: false, reason: 'no_credentials' };
  ctx.log('info', 'login state missing; trying stored credentials');

  try {
    await sdk.abortable(
      page.goto('https://www.autosandcartalk.com/login/', {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(remainingMs(deadline, sdk.SkillError), NAV_TIMEOUT_MAX),
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(error, sdk)) throw error;
    return { ok: false, reason: 'login_page_failed' };
  }
  await settleChallenge(page, { sdk, signal, ctx, deadline });

  const already = await page.locator('a[href*="/logout"]').count().catch(() => 0);
  if (!already) {
    try {
      await page.fill('input[name="login"]', '', { timeout: 15000 });
      await page.fill('input[name="login"]', creds.username, { timeout: 15000 });
      await page.fill('input[name="password"]', '', { timeout: 15000 });
      await page.fill('input[name="password"]', creds.password, { timeout: 15000 });
      await page.locator('input[name="password"]').press('Enter');
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      return { ok: false, reason: 'login_form_failed' };
    }
  }

  const end = Math.min(deadline, Date.now() + 25000);
  while (Date.now() < end) {
    const state = await sdk.abortable(
      page.evaluate((challengeSource) => {
        const text = `${document.title} ${document.body?.innerText || ''}`;
        return {
          url: location.href,
          password: Boolean(document.querySelector('input[name="password"]')),
          // XenForo 登录后 /login/ 会显示「You are already logged in」，头部
          // 会员区有昵称，但没有 logout 链接，所以不能只看 logout。
          loggedIn: !document.querySelector('input[name="password"]') && (
            Boolean(document.querySelector('.p-navgroup--member'))
            || /already logged in|已经登录/i.test(document.body?.innerText || '')
            || !/\/login\/?$/.test(location.pathname)
          ),
          challenge: new RegExp(challengeSource, 'i').test(text),
        };
      }, CHALLENGE_RE.source),
      signal,
    ).catch(() => null);
    if (state?.challenge) {
      await settleChallenge(page, { sdk, signal, ctx, deadline });
      continue;
    }
    if (state?.loggedIn && !state.password) return { ok: true };
    await sdk.abortable(sdk.sleep(1000), signal);
  }
  return { ok: false, reason: 'login_not_confirmed' };
}

export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  const normalized = normalizeParams(params, sdk.SkillError);
  const {
    subject,
    body,
    boardUrl,
    imageUrls,
    dryRun,
    vin,
    sourceUrl,
    accountRef,
    timeoutMs,
    artifactDir,
  } = normalized;
  const { signal } = ctx;
  const deadline = Date.now() + timeoutMs;

  if (imageUrls.length > 0 && !artifactDir) {
    throw new sdk.SkillError('artifact_write_failed', 'artifactDir is required when imageUrls are provided');
  }

  // SSRF 兜底：版块地址与所有图片地址都先过公网校验。
  if (boardUrl) await sdk.assertPublicHttpUrl(boardUrl);
  for (const imageUrl of imageUrls) await sdk.assertPublicHttpUrl(imageUrl);
  const postThreadUrl = boardUrl ? derivePostThreadUrl(boardUrl, sdk.SkillError) : null;

  let close = null;

  try {
    const profileDir = resolveProfileDir(params, sdk, accountRef);

    ctx.progress(5, 'downloading images');
    const failedImageUrls = [];
    let downloadable = [];
    if (imageUrls.length > 0) {
      let downloaded = {};
      try {
        downloaded = await sdk.downloadImages({
          urls: imageUrls,
          artifactDir,
          maxTotalBytes: MAX_TOTAL_IMAGE_BYTES,
          signal,
          allowedImageHosts: new Set(imageUrls.map((url) => new URL(url).hostname.toLowerCase())),
          onDownloaded: (entry) => ctx.log('info', `downloaded ${entry.name} (${entry.bytes} bytes)`),
          onSkipped: (reason, sourceUrl) => ctx.log('warn', `skipped image (${reason}): ${sourceUrl}`),
        }) ?? {};
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        ctx.log('warn', `image download failed, continuing without attachments: ${error?.message ?? error}`);
        downloaded = {};
      }
      const images = Array.isArray(downloaded.images) ? downloaded.images : [];
      const downloadedSources = new Set(images.map((image) => image.sourceUrl));
      failedImageUrls.push(...imageUrls.filter((url) => !downloadedSources.has(url)));
      downloadable = images.map((image) => ({
        path: path.join(artifactDir, image.name),
        sourceUrl: image.sourceUrl,
        bytes: image.bytes,
      }));
      ctx.log('info', `images ready: ${downloadable.length}, download skipped: ${failedImageUrls.length}`);
    }

    ctx.log('info', `launching chrome (profile=${profileDir}, dryRun=${dryRun})`);
    ctx.progress(10, 'launching browser');

    // 发帖必须可见：Cloudflare / 登录态异常时需要人看一眼；正常流程不会弹窗给用户。
    const launchPromise = sdk.launchChrome({ profileDir, headless: false });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) Promise.resolve(late?.close?.()).catch(() => {});
      },
      () => {},
    );

    let launched;
    try {
      launched = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }
    close = typeof launched?.close === 'function' ? launched.close.bind(launched) : null;

    const context = launched?.context;
    const page = launched?.page
      ?? context?.pages?.()[0]
      ?? (context ? await sdk.abortable(context.newPage(), signal) : null);
    if (!page) {
      throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');
    }

    ctx.log('info', 'browser ready');
    ctx.progress(20, 'opening composer');

    if (!postThreadUrl) {
      try {
        await sdk.abortable(
          page.goto('https://www.autosandcartalk.com/', {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(remainingMs(deadline, sdk.SkillError), NAV_TIMEOUT_MAX),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
      await settleChallenge(page, { sdk, signal, ctx, deadline });
      const resolved = await discoverPostThreadUrl(page, sdk, signal);
      await sdk.assertPublicHttpUrl(resolved);
      ctx.log('info', `discovered post-thread entry: ${resolved}`);
      try {
        await sdk.abortable(
          page.goto(resolved, {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(remainingMs(deadline, sdk.SkillError), NAV_TIMEOUT_MAX),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
    } else {
      try {
        await sdk.abortable(
          page.goto(postThreadUrl, {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(remainingMs(deadline, sdk.SkillError), NAV_TIMEOUT_MAX),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
    }

    parseBoardUrl(page.url(), sdk.SkillError);
    await settleChallenge(page, { sdk, signal, ctx, deadline });

    ctx.progress(35, 'waiting for composer');
    try {
      await sdk.abortable(
        page.waitForSelector('input[name="title"], input[name="password"], .blockMessage--error', {
          state: 'attached',
          timeout: Math.min(remainingMs(deadline, sdk.SkillError), LIST_WAIT_TIMEOUT_MS),
        }),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      const notice = await readPageNotice(page, sdk, signal);
      if (notice) {
        throw new sdk.SkillError(
          'rate_limited',
          `Autos and Cart Talk 暂时不接受发帖（${notice}）；本次未提交，可稍后重试`,
        );
      }
      throw new sdk.SkillError('selector_timeout', `post-thread page did not load: ${error?.message ?? error}`);
    }

    let composerState = await readComposerState(page, sdk, signal);
    if (composerState.loginForm || /\/login\/?$/.test(composerState.path)) {
      const login = await autoLogin(page, { sdk, signal, ctx, deadline });
      if (!login.ok) {
        throw new sdk.SkillError(
          'account_not_logged_in',
          `account ${accountRef} is not logged in (auto-login: ${login.reason})`,
        );
      }
      // 登录后回到原来的发帖页继续。
      try {
        await sdk.abortable(
          page.goto(postThreadUrl, {
            waitUntil: 'domcontentloaded',
            timeout: Math.min(remainingMs(deadline, sdk.SkillError), NAV_TIMEOUT_MAX),
          }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
      await settleChallenge(page, { sdk, signal, ctx, deadline });
      composerState = await readComposerState(page, sdk, signal);
    }
    if (!composerState.composer) {
      const hint = composerState.errors.length > 0 ? `: ${composerState.errors.join(' | ')}` : '';
      const notice = matchRateLimitNotice(composerState.bodyText);
      if (notice) {
        throw new sdk.SkillError(
          'rate_limited',
          `Autos and Cart Talk 限制了发帖频率（${notice}）；本次未提交，可稍后重试`,
        );
      }
      if (!composerState.loggedIn) {
        throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
      }
      // 已登录但发帖框没出现：权限/待审核是页面结构或账号状态问题，不要误报成未登录。
      throw new sdk.SkillError('selector_timeout', `post-thread composer did not appear${hint}`);
    }

    ctx.progress(50, 'filling title');
    await fillTitle(page, subject, sdk, signal, deadline);

    ctx.progress(60, 'uploading attachments');
    // 站点实测单个附件 >2MB 会一直卡在 0%，这类图不上传，直接把地址退回正文。
    const { uploadable, oversized } = partitionUploadable(downloadable);
    for (const file of oversized) failedImageUrls.push(file.sourceUrl);
    if (oversized.length > 0) {
      ctx.log(
        'warn',
        `${oversized.length} image(s) over ${MAX_UPLOAD_BYTES} bytes were not uploaded; URLs appended to body`,
      );
    }
    const upload = await uploadAttachments(page, uploadable, { sdk, signal, ctx, deadline });
    for (const file of uploadable) {
      if (!upload.attached.has(file.sourceUrl)) failedImageUrls.push(file.sourceUrl);
    }
    if (upload.skipped > 0) {
      ctx.log('warn', `attachments skipped: ${upload.skipped}/${uploadable.length}; URLs appended to body`);
    }

    ctx.progress(75, 'filling body');
    await fillBody(page, buildPostBody(body, failedImageUrls), sdk, signal, deadline);
    ctx.log(
      'info',
      `form filled (title ${subject.length} chars, body ${body.length} chars, `
        + `attachments ${upload.attached.size}/${downloadable.length}, image links ${failedImageUrls.length})`
        + (vin ? `, vin=${vin}` : ''),
    );

    if (dryRun) {
      ctx.progress(90, 'dry run preview');
      if (artifactDir) {
        const previewPath = path.join(artifactDir, 'preview.png');
        try {
          await sdk.abortable(page.screenshot({ path: previewPath, fullPage: true }), signal);
        } catch (error) {
          if (isAbort(error, sdk)) throw error;
          throw new sdk.SkillError('artifact_write_failed', `failed to write preview: ${error?.message ?? error}`);
        }
        ctx.log('info', `dry run complete, preview at ${previewPath}`);
      }
      ctx.progress(100, 'dry run complete');
      return buildPostResult({ dryRun: true, sourceUrl });
    }

    ctx.progress(85, 'submitting');
    await clickSubmit(page, sdk, signal);

    // 提交已发生：从这里开始只能返回 postUrl 或 need_human。
    const postUrl = await confirmSubmitted(page, { sdk, signal, deadline });
    ctx.log('info', `post published at ${postUrl}`);
    ctx.progress(100, 'posted');
    return buildPostResult({ dryRun: false, postUrl, sourceUrl });
  } finally {
    if (close) {
      try {
        await close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
