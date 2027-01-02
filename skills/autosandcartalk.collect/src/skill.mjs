import { settleChallenge as settleCloudflareChallenge } from '../deps/core.cloudflare/src/cloudflare.mjs';
// skill: autosandcartalk.collect@0.1.1
//
// 只读采集：用 runner 注入的持久 Chrome profile 打开 Autos and Car Talk
// （XenForo 2）的版块页或搜索结果页，抽取帖子标题、链接、作者、发帖时间与摘要。
//
// 站点实测（ops/promotion/channels/autosandcartalk.md、ops/tools/pw/act-login.mjs）：
//   - 帖子行：.structItem；标题：.structItem-title a；
//   - 作者与发帖时间在 .structItem-parts（a.username / time[datetime]）；
//   - 空版块仍有 .blockMessage--empty，分类页是 .nodeList 而不是 .structItem。
// 因此能区分「0 条」与「页面结构不认识 / 走错页面」。
//
// 错误码：url_not_allowed / not_a_board_page / account_not_logged_in /
//         browser_launch_failed / page_load_timeout / selector_timeout / need_human。
// 取消：所有等待都包 abortable / 带 signal 的 sleep，AbortError 原样抛出。
//
// 除 id/version/execute 外导出的纯函数只服务于 test/*.test.mjs（契约 §6），
// 顶层没有任何副作用。

const SITE = 'autosandcartalk.com';
const ALLOWED_HOSTS = new Set(['autosandcartalk.com', 'www.autosandcartalk.com']);

const MAX_POSTS_MIN = 1;
const MAX_POSTS_MAX = 50;
const MAX_POSTS_DEFAULT = 20;
const TIMEOUT_MIN = 5000;
const TIMEOUT_MAX = 600000;
const TIMEOUT_DEFAULT = 180000;

const LIST_WAIT_TIMEOUT_MS = 20000;
// Cloudflare 挑战超过这个时间仍不放行就交回人工，不把 run 拖到超时。
const CHALLENGE_GRACE_MS = 15000;
const CHALLENGE_RE =
  /just a moment|checking your browser|verify you are human|attention required|pardon our interruption|ddos-guard/i;

/** 本地参数错误类：execute 里替换成 ctx.sdk.SkillError，单测里直接断言 code。 */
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
 * 参数归一：maxPosts 与 timeoutMs 夹到合法区间，headless 只认布尔值、默认 true。
 * @param {unknown} raw
 * @param {new (code: string, message: string) => Error} [ErrorImpl]
 */
export function normalizeParams(raw, ErrorImpl = SkillParamError) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const boardUrl = parseBoardUrl(input.boardUrl, ErrorImpl);
  return {
    boardUrl: boardUrl.href,
    maxPosts: clamp(parseIntOr(input.maxPosts, MAX_POSTS_DEFAULT), MAX_POSTS_MIN, MAX_POSTS_MAX),
    headless: typeof input.headless === 'boolean' ? input.headless : true,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
  };
}

/** 输出形状固定为 { site, boardUrl, posts[], count }；缺字段补 null。 */
export function buildCollectResult(boardUrl, posts = []) {
  const normalized = (Array.isArray(posts) ? posts : []).map((post) => ({
    url: post?.url ?? null,
    title: post?.title ?? null,
    author: post?.author ?? null,
    postedAt: post?.postedAt ?? null,
    excerpt: post?.excerpt ?? null,
  }));
  return {
    site: SITE,
    boardUrl,
    posts: normalized,
    count: normalized.length,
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
    // 页面正在跳转时读不到状态，下一轮再看。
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

const EXTRACT_POSTS = () => {
  const clean = (value) => {
    if (value === null || value === undefined) return null;
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const absolute = (href) => {
    try {
      return new URL(href, window.location.href).href;
    } catch {
      return null;
    }
  };
  const seen = new Set();
  const items = [];

  for (const row of document.querySelectorAll('.structItem')) {
    const anchor = row.querySelector('.structItem-title a[href], a[href*="/threads/"]');
    const url = anchor ? absolute(anchor.getAttribute('href')) : null;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const authorEl = row.querySelector('.structItem-parts a.username') ?? row.querySelector('a.username');
    const timeEl = row.querySelector('.structItem-parts time[datetime]') ?? row.querySelector('time[datetime]');
    const minor = row.querySelector('.structItem-minor') ?? row.querySelector('.structItem-preview');
    items.push({
      url,
      title: clean(anchor.textContent),
      author: authorEl ? clean(authorEl.textContent) : null,
      postedAt: timeEl ? (timeEl.getAttribute('datetime') || clean(timeEl.textContent)) : null,
      excerpt: minor ? (clean(minor.textContent)?.slice(0, 300) ?? null) : null,
    });
  }

  // 布局漂移兜底：没有 .structItem 时按帖子链接抽标题，其余字段留 null。
  if (items.length === 0) {
    for (const anchor of document.querySelectorAll('a[href*="/threads/"]')) {
      const url = absolute(anchor.getAttribute('href'));
      if (!url || seen.has(url)) continue;
      let pathname;
      try {
        pathname = new URL(url).pathname;
      } catch {
        continue;
      }
      if (!/^\/threads\/[^/]+\.\d+\/?$/.test(pathname)) continue;
      const title = clean(anchor.textContent);
      if (!title) continue;
      seen.add(url);
      items.push({ url, title, author: null, postedAt: null, excerpt: null });
    }
  }

  return {
    finalUrl: window.location.href,
    pageTitle: document.title,
    listFound: Boolean(document.querySelector(
      '.js-threadList, .structItemContainer, .structItem, .blockMessage--empty, .block--messages, '
        + '.blockMessage, .no-results',
    )),
    categoryPage: Boolean(document.querySelector('.nodeList, .block--category, .categoryList')),
    loginWall: /\/login\/?$/.test(window.location.pathname)
      || Boolean(document.querySelector('input[name="password"]')),
    errorText: [...document.querySelectorAll('.blockMessage--error, .formRow .error, .js-error')]
      .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' | '),
    items,
  };
};

export const id = 'autosandcartalk.collect';
export const version = '0.1.4';

/**
 * @param {{ params: object, ctx: {signal: AbortSignal, log: Function, progress: Function, sdk: object} }} input
 */
export async function execute({ params, ctx }) {
  const { sdk } = ctx;
  const { boardUrl, maxPosts, headless, timeoutMs } = normalizeParams(params, sdk.SkillError);
  const { signal } = ctx;
  const deadline = Date.now() + timeoutMs;
  const accountRef = typeof params?.accountRef === 'string' && params.accountRef.trim() !== ''
    ? params.accountRef.trim()
    : 'autosandcartalk-main';

  // 采集任意 URL 前的 SSRF 兜底；host 白名单已在 normalizeParams 校验。
  await sdk.assertPublicHttpUrl(boardUrl);

  let close = null;

  try {
    const profileDir = resolveProfileDir(params, sdk, accountRef);
    ctx.log('info', `launching chrome (headless=${headless}, profile=${profileDir})`);
    ctx.progress(5, 'launching browser');

    const launchPromise = sdk.launchChrome({ profileDir, headless });
    // abort 先于 launch 结算时，launch 之后仍会返回一个实例，需要补关。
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
    ctx.progress(15, 'browser ready');

    if (page.url() !== boardUrl) {
      try {
        await sdk.abortable(
          page.goto(boardUrl, { waitUntil: 'domcontentloaded', timeout: remainingMs(deadline, sdk.SkillError) }),
          signal,
        );
      } catch (error) {
        if (isAbort(error, sdk)) throw error;
        throw new sdk.SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
      }
    }

    // 重定向后仍必须是白名单站点，避免被带去第三方登录页。
    parseBoardUrl(page.url(), sdk.SkillError);

    ctx.progress(40, 'waiting for cloudflare');
    await settleChallenge(page, { sdk, signal, ctx, deadline });

    ctx.progress(60, 'waiting for thread list');
    try {
      await sdk.abortable(
        page.waitForSelector(
          '.structItem, .js-threadList, .blockMessage, .no-results, .block--messages',
          { state: 'attached', timeout: Math.min(remainingMs(deadline, sdk.SkillError), LIST_WAIT_TIMEOUT_MS) },
        ),
        signal,
      );
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError(
        'selector_timeout',
        `thread list did not appear: ${error?.message ?? error}`,
      );
    }

    ctx.progress(80, 'extracting posts');
    let pageData;
    try {
      pageData = await sdk.abortable(page.evaluate(EXTRACT_POSTS), signal);
    } catch (error) {
      if (isAbort(error, sdk)) throw error;
      throw new sdk.SkillError('page_load_timeout', `failed to extract posts: ${error?.message ?? error}`);
    }

    const posts = (pageData?.items ?? []).filter((post) => post.url && post.title).slice(0, maxPosts);

    if (posts.length === 0) {
      // 区分「真的 0 条」与「结构不认识 / 走错页面」，不静默返回空。
      if (pageData?.loginWall) {
        throw new sdk.SkillError('account_not_logged_in', `account ${accountRef} is not logged in`);
      }
      if (pageData?.categoryPage) {
        throw new sdk.SkillError(
          'not_a_board_page',
          'boardUrl points to a category page; pass a forum board or search results URL',
        );
      }
      if (pageData?.errorText) {
        throw new sdk.SkillError(
          'selector_timeout',
          `page returned an error instead of a thread list: ${pageData.errorText}`,
        );
      }
      if (!pageData?.listFound) {
        throw new sdk.SkillError(
          'selector_timeout',
          'no recognizable thread list on the page; site layout may have changed',
        );
      }
      ctx.log('info', 'board page loaded with zero threads');
    }

    ctx.progress(100, 'done');
    ctx.log('info', `extracted ${posts.length} post(s) from ${pageData?.finalUrl ?? boardUrl}`);

    const result = buildCollectResult(boardUrl, posts);
    // v0.1.1：原有 site/boardUrl/posts/count 保持不变，追加统一市场信号 items[]。
    result.items = buildAutosMarketItems(posts);
    return result;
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

// ---------------------------------------------------------------------------
// 统一市场信号映射（v0.3.1 ops.market_signal）：在保留既有输出字段的同时，
// 追加 items[]（帖子/视频 → 车辆与意向线索，低置信度标注）与 replies[]（评论）。
// ---------------------------------------------------------------------------

const MARKET_SITE = 'autosandcartalk';
const MARKET_BRANDS = [
  ['Toyota', ['toyota']], ['Lexus', ['lexus']], ['Honda', ['honda']],
  ['Mercedes-Benz', ['mercedes-benz', 'mercedes benz', 'mercedes', 'benz', 'merc']],
  ['BMW', ['bmw']], ['Audi', ['audi']], ['Volkswagen', ['volkswagen', 'vw']],
  ['Ford', ['ford']], ['Nissan', ['nissan']], ['Hyundai', ['hyundai']], ['Kia', ['kia']],
  ['Peugeot', ['peugeot']], ['Mitsubishi', ['mitsubishi']], ['Chevrolet', ['chevrolet', 'chevy']],
  ['Land Rover', ['land rover', 'landrover', 'range rover', 'rangerover']], ['Jeep', ['jeep']],
  ['Mazda', ['mazda']], ['Subaru', ['subaru']], ['Isuzu', ['isuzu']], ['Suzuki', ['suzuki']],
  ['Renault', ['renault']], ['Dacia', ['dacia']], ['Citroen', ['citroen', 'citroën']],
  ['Volvo', ['volvo']], ['Porsche', ['porsche']], ['Tesla', ['tesla']], ['GMC', ['gmc']],
  ['Dodge', ['dodge']], ['Chery', ['chery']], ['Geely', ['geely']], ['BYD', ['byd']],
  ['MG', ['mg']], ['Haval', ['haval']], ['Great Wall', ['great wall', 'gwm']],
  ['Changan', ['changan']], ['Jetour', ['jetour']], ['GAC', ['gac']], ['JAC', ['jac']],
  ['Foton', ['foton']], ['Sinotruk', ['sinotruk', 'howo']], ['Shacman', ['shacman']],
  ['Zeekr', ['zeekr']], ['XPeng', ['xpeng']], ['NIO', ['nio']],
];
const MARKET_MODEL_STOP = new Set([
  'for', 'sale', 'selling', 'sell', 'buy', 'buying', 'wanted', 'want', 'need', 'needed', 'urgent',
  'swap', 'call', 'whatsapp', 'dm', 'pm', 'price', 'negotiable', 'cheap', 'clean', 'neat',
  'registered', 'tokunbo', 'foreign', 'nigerian', 'accident', 'free', 'direct', 'owner', 'with',
  'and', 'in', 'at', 'on', 'to', 'from', 'of', 'the', 'a', 'an', 'only', 'full', 'low', 'mileage',
  'automatic', 'manual', 'petrol', 'diesel', 'leather', 'papers', 'duty', 'cleared', 'car', 'cars',
  'vehicle', 'vehicles', 'suv', 'sedan', 'available', 'now', 'new', 'used', 'black', 'white',
  'silver', 'grey', 'gray', 'red', 'blue', 'green', 'yellow', 'brown', 'gold', 'orange', 'beige',
  'like', 'brand', 'very', 'hot', 'fresh', 'bank', 'loan', 'request', 'bulk', 'wholesale',
]);

function marketEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从社交文案启发式解析 { brand, model, year }，不确定返回 null。 */
export function parseMarketVehicleFields(text) {
  const out = { brand: null, model: null, year: null };
  if (typeof text !== 'string' || text.trim() === '') return out;
  const clean = text.replace(/\s+/g, ' ').trim();
  const yearRe = /\b(19[7-9]\d|20[0-2]\d)\b/g;
  let ym;
  while ((ym = yearRe.exec(clean)) !== null) {
    const after = clean.slice(ym.index + ym[0].length, ym.index + ym[0].length + 8).toLowerCase();
    const before = ym.index > 0 ? clean[ym.index - 1] : '';
    if (before === '.' || before === ',' || before === '₦') continue;
    if (/^\s*(cc|km|kms|miles?|mi|hp|kw|litres?|liters?|l\b|m\b)\b/.test(after)) continue;
    if (Number(ym[0]) <= 2027) { out.year = Number(ym[0]); break; }
  }
  const lower = clean.toLowerCase();
  let best = null;
  for (const [brand, aliases] of MARKET_BRANDS) {
    for (const alias of aliases) {
      const re = new RegExp(`(^|[^a-z0-9])${marketEscape(alias)}(?![a-z0-9])`, 'i');
      const match = re.exec(lower);
      if (!match) continue;
      const index = match.index + match[1].length;
      if (!best || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { brand, index, alias };
      }
    }
  }
  if (!best) return out;
  out.brand = best.brand;
  let rest = clean.slice(best.index + best.alias.length).replace(/^[\s\-–—:.,]+/, '');
  rest = rest.split(/\s+[|–—]\s+|[|,;()[\]{}!?\n]/)[0] || '';
  const tokens = [];
  for (const rawToken of rest.split(/\s+/).filter(Boolean)) {
    const token = rawToken.replace(/^[-–—:]+|[-–—:]+$/g, '');
    if (token === '') continue;
    const lowered = token.toLowerCase().replace(/[.]+$/, '');
    if (MARKET_MODEL_STOP.has(lowered)) break;
    if (/^(19[7-9]\d|20[0-2]\d)$/.test(token)) continue;
    if (/^\d+(?:\.\d+)?(?:k|m)$/i.test(token)) break;
    if (!/[a-z0-9]/i.test(token)) break;
    tokens.push(token);
    if (tokens.length >= 3) break;
  }
  if (tokens.length > 0) out.model = tokens.join(' ');
  return out;
}

const MARKET_CURRENCY_TOKENS = [
  ['NGN', /₦|\bngn\b|\bnaira\b/i], ['LRD', /\blrd\b|l\$/i], ['GMD', /\bgmd\b|\bdalasis?\b/i],
  ['AOA', /\baoa\b|\bkz\b|\bkwanzas?\b/i], ['CDF', /\bcdf\b|\bfc\b|\bfrancs?\s+congolais\b/i],
  ['XOF', /\bxof\b/i], ['XAF', /\bxaf\b/i], ['EUR', /€|\beur\b|\beuros?\b/i],
  ['GBP', /£|\bgbp\b|\bpounds?\b/i], ['USD', /\busd\b|\bus\s?\$|\$|\bdollars?\b/i],
];
const MARKET_MULTIPLIERS = Object.freeze({ k: 1e3, m: 1e6, b: 1e9 });

/** 解析价格文本为 { amount, currency }（多币种/千分位/缩写倍数）。 */
export function parseMarketPriceText(raw, defaultCurrency = null) {
  if (raw === null || raw === undefined) return { amount: null, currency: null };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return { amount: null, currency: null };
    return { amount: Math.round(raw), currency: defaultCurrency };
  }
  if (typeof raw !== 'string') return { amount: null, currency: null };
  const text = raw.trim();
  if (text === '') return { amount: null, currency: null };
  const lower = text.toLowerCase();
  let currency = null;
  for (const [cur, re] of MARKET_CURRENCY_TOKENS) {
    if (re.test(lower)) { currency = cur; break; }
  }
  if (!currency && /\bfcfa\b|\bcfa\b/i.test(lower)) currency = ['XAF', 'XOF'].includes(defaultCurrency) ? defaultCurrency : 'XOF';
  if (!currency) currency = defaultCurrency;
  const cleaned = lower
    .replace(/₦|naira|ngn|gmd|dalasis?|lrd|\bl\s?\$|aoa|\bkz\b|kwanzas?|cdf|fcfa|cfa|\bfc\b|xof|xaf|usd|\bus\s?\$|\$|dollars?|€|\beur\b|euros?|£|\bgbp\b|pounds?/g, ' ')
    .replace(/\bmilliards?\b|\bbillions?\b/g, 'b')
    .replace(/\bmillions?\b|\bmilh(?:ão|ões|ao|oes)\b/g, 'm')
    .replace(/\bmille\b|\bthousand\b|\bmil\b/g, 'k');
  const match = cleaned.match(/\d[\d\s.,]*\s*(?:[kmb]\b)?/);
  if (!match) return { amount: null, currency };
  let token = match[0].trim();
  let multiplier = 1;
  const mult = token.match(/([kmb])\s*$/);
  if (mult) { multiplier = MARKET_MULTIPLIERS[mult[1]]; token = token.slice(0, mult.index).trim(); }
  token = token.replace(/\s+/g, '').replace(/[.,]+$/, '');
  if (token === '' || !/\d/.test(token)) return { amount: null, currency };
  const hasComma = token.includes(',');
  const hasDot = token.includes('.');
  let normalized;
  if (hasComma && hasDot) {
    normalized = token.lastIndexOf(',') > token.lastIndexOf('.')
      ? token.replace(/\./g, '').replace(/,/g, '.')
      : token.replace(/,/g, '');
  } else if (hasComma) {
    normalized = /^\d{1,3}(,\d{3})+$/.test(token) || !/^\d+,\d{1,2}$/.test(token)
      ? token.replace(/,/g, '') : token.replace(',', '.');
  } else if (hasDot) {
    normalized = /^\d{1,3}(\.\d{3})+$/.test(token) ? token.replace(/\./g, '') : token;
  } else {
    normalized = token;
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return { amount: null, currency };
  return { amount: Math.round(value * multiplier), currency };
}

/** 从文案里找价格（优先带币种符号/price 关键字/千分位或缩写倍数，避免把年款当价格）。 */
export function extractMarketPrice(raw, defaultCurrency = null) {
  if (typeof raw !== 'string' || raw.trim() === '') return { amount: null, currency: null };
  const text = raw.replace(/\s+/g, ' ');
  const cur = '(?:₦|NGN|Naira|GMD|Dalasis?|LRD|L\\$|AOA|Kz|Kwanza(?:s)?|XOF|XAF|FCFA|CFA|CDF|FC|USD|US\\$|\\$|EUR|€|GBP|£)';
  const num = '(\\d[\\d.,]*(?:\\s*(?:[kKmMbB]|million|mille|milliard|billion)\\b)?)';
  for (const re of [new RegExp(`${cur}\\s*${num}`, 'i'), new RegExp(`${num}\\s*${cur}`, 'i')]) {
    const match = text.match(re);
    if (!match) continue;
    const parsed = parseMarketPriceText(match[0], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  const keyword = text.match(/(?:price|prix|pre[çc]o|cost|asking)\s*[:\-]?\s*(\d[\d\s.,]*(?:\s*(?:[kKmMbB]|million|thousand|mille)\b)?)/i);
  if (keyword) {
    const parsed = parseMarketPriceText(keyword[1], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  const grouped = text.match(/\b(\d+(?:[.,]\d{3})+(?:[.,]\d{1,2})?)\b/);
  if (grouped) {
    const parsed = parseMarketPriceText(grouped[1], defaultCurrency);
    if (parsed.amount !== null && parsed.amount >= 100) return parsed;
  }
  const abbreviated = text.match(/\b(\d+(?:\.\d+)?\s*(?:[kKmM]|million|thousand)\b)/);
  if (abbreviated) {
    const parsed = parseMarketPriceText(abbreviated[1], defaultCurrency);
    if (parsed.amount !== null) return parsed;
  }
  return { amount: null, currency: null };
}

export function detectMarketCondition(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  if (/\b(brand[\s-]?new|neuf|neuve|novo|nova|zero[\s-]?km)\b/i.test(text)) return 'new';
  if (/\b(used|occasion|tokunbo|foreign\s+used|nigerian\s+used|second[\s-]?hand|usado|seminovo)\b/i.test(text)) return 'used';
  return null;
}

const MARKET_PROCUREMENT_RE = /\b(bulk|wholesale|wholesaler|procurement|procure|tender|fleet\s+order|container\s+order|large\s+quantit(?:y|ies)|in\s+quantit(?:y|ies)|sourcing|en\s+gros|grosso|atacado)\b|\b(?:need|needed|want|wanted|looking\s+for|seeking|request(?:ing)?)\b[^.!?\n]{0,40}\b(?:\d+\s*(?:units?|cars?|vehicles?|pieces?)|units?|quantity|bulk|wholesale|suppliers?|containers?)\b|\b(?:\d+\s*)?(?:units?|pieces?|quantity)\b[^.!?\n]{0,25}\b(?:needed|wanted|required)\b|\b(?:supplier|suppliers|supply)\b[^.!?\n]{0,20}\b(?:needed|wanted|required|seeking|looking)\b|\b(?:import|importer|importing|importation)\b[^.!?\n]{0,25}\b(?:request|needed|wanted|looking|want|need)\b|\b(?:need|want|looking|seeking|request)\b[^.!?\n]{0,25}\b(?:import|importer|importing|importation)\b/i;
const MARKET_BUY_RE = /\b(wanted|want(?:s|ed)?\s+to\s+buy|buying|looking\s+for|look\s+for|in\s+need\s+of|need(?:ed|s)?|seeking|request(?:ing|ed)?|searching\s+for|who\s+has|anyone\s+selling|on\s+the\s+lookout|urgent(?:ly)?\s+need)\b|\b(recherche|achat|ach(?:e|è)te|acheter|cherche|besoin\s+de|demande)\b|\b(procura|comprar|preciso\s+de|busco|necesito|compro)\b/i;
const MARKET_SELL_RE = /\b(for\s+sale|on\s+sale|selling|available\s+for|price|à\s+vendre|a\s+vendre|vends?|venda|vende-se|venta)\b|₦|\bngn\b|\bgmd\b|\blrd\b|\bkz\b|\bfcfa\b|\bcdf\b|\busd\b|\$/i;
const MARKET_PRICE_ASK_RE = /\b(how\s+much|what(?:'s|\s+is)?\s+(?:the\s+|your\s+)?(?:last\s+|final\s+|asking\s+)?price|last\s+price|final\s+price|best\s+price|asking\s+price|price\s+(?:please|pls|plz|abeg)|pm\s+price|dm\s+price)\b|\bprice\s*\?|\bprice\b[^.!?\n]{0,15}\?|\?[^.!?\n]{0,15}\bprice\b|\b(combien|quel\s+est\s+le\s+prix|dernier\s+prix|prix\s*\?)\b|\b(quanto\s+custa|qual\s+o\s+pre[çc]o|pre[çc]o\s*\?)\b/i;

function marketCleanIntent(text) {
  return String(text)
    .replace(/\bno need\b|\bneeds? nothing\b|\bnot needed\b/gi, ' ')
    .replace(/\bneed(?:s|ed)?\s+(?:urgent\s+)?(?:sale|selling|money|cash)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 社交文案意图（低置信度标注）：默认 sell 0.4，明确卖车 0.68，buy 0.7，procurement 0.72。 */
export function inferMarketRelation(text, options = {}) {
  const defaultType = options.defaultType ?? 'sell';
  if (typeof text !== 'string' || text.trim() === '') return { relationType: defaultType, confidence: 0.4 };
  const cleaned = marketCleanIntent(text);
  if (MARKET_PROCUREMENT_RE.test(cleaned)) return { relationType: 'procurement', confidence: 0.72 };
  if (MARKET_BUY_RE.test(cleaned)) return { relationType: 'buy', confidence: 0.7 };
  if (MARKET_SELL_RE.test(cleaned)) return { relationType: 'sell', confidence: 0.68 };
  return { relationType: defaultType, confidence: 0.4 };
}

/** 评论意图：询价 price_ask 0.75 > procurement 0.68 > buy 0.65 > sell 0.4。 */
export function inferMarketReplyRelation(text) {
  if (typeof text !== 'string' || text.trim() === '') return { relationType: 'sell', confidence: 0.4 };
  const cleaned = marketCleanIntent(text);
  if (MARKET_PRICE_ASK_RE.test(cleaned)) return { relationType: 'price_ask', confidence: 0.75 };
  if (MARKET_PROCUREMENT_RE.test(cleaned)) return { relationType: 'procurement', confidence: 0.68 };
  if (MARKET_BUY_RE.test(cleaned)) return { relationType: 'buy', confidence: 0.65 };
  return { relationType: 'sell', confidence: 0.4 };
}

export function buildMarketItems(posts, options = {}) {
  const site = options.site ?? MARKET_SITE;
  const sourceType = options.sourceType ?? 'forum_post';
  const titleFromText = Boolean(options.titleFromText);
  const out = [];
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || typeof post !== 'object') continue;
    const text = typeof post.text === 'string' ? post.text : '';
    if (!text && !post.url) continue;
    const vehicle = parseMarketVehicleFields(text);
    const price = extractMarketPrice(text, null);
    const relation = inferMarketRelation(text);
    out.push({
      site,
      sourceType,
      url: post.url ?? null,
      postedAt: post.postedAt ?? null,
      authorName: post.authorName ?? post.authorUid ?? null,
      authorUrl: post.authorProfileUrl ?? null,
      countryCode: null,
      language: null,
      text,
      title: titleFromText ? (text || null) : null,
      brand: vehicle.brand,
      model: vehicle.model,
      year: vehicle.year,
      price: price.amount,
      currency: price.amount === null ? null : price.currency,
      condition: detectMarketCondition(text),
      relationType: relation.relationType,
      confidence: relation.confidence,
      evidenceUrl: post.url ?? null,
      raw: {
        authorUid: post.authorUid ?? null,
      },
    });
  }
  return out;
}

export function buildMarketReplies(posts, options = {}) {
  const site = options.site ?? MARKET_SITE;
  const out = [];
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || typeof post !== 'object') continue;
    for (const comment of Array.isArray(post.comments) ? post.comments : []) {
      if (!comment || typeof comment !== 'object') continue;
      const text = typeof comment.text === 'string' ? comment.text : '';
      if (!text && !comment.authorName && !comment.authorUid) continue;
      const relation = inferMarketReplyRelation(text);
      const commentUrl = comment.url ?? post.url ?? null;
      out.push({
        site,
        sourceType: 'comment',
        postUrl: post.url ?? null,
        url: commentUrl,
        authorName: comment.authorName ?? comment.authorUid ?? null,
        authorUrl: comment.authorProfileUrl ?? null,
        text,
        postedAt: parseMarketPostedAt(comment.postedAt),
        relationType: relation.relationType,
        confidence: relation.confidence,
        evidenceUrl: commentUrl,
        raw: {
          authorUid: comment.authorUid ?? null,
        },
      });
    }
  }
  return out;
}

function parseMarketPostedAt(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const lower = text.toLowerCase();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const parsed = Date.parse(text.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  const now = Date.now();
  if (/^(just now|now|today)$/.test(lower)) return new Date(now).toISOString();
  if (/^yesterday$/.test(lower)) return new Date(now - 86400000).toISOString();
  const rel = lower.match(/^(?:about\s+)?(?:an?|one|\d+)\s*(second|sec|minute|min|hour|hr|day|week|month|year)s?\s+ago/);
  if (rel) {
    const amountText = lower.match(/^(?:about\s+)?(an?|one|\d+)/)?.[1] ?? '';
    const amount = ['a', 'an', 'one'].includes(amountText) ? 1 : Number(amountText);
    const unitMs = { second: 1000, sec: 1000, minute: 60000, min: 60000, hour: 3600000, hr: 3600000, day: 86400000, week: 604800000, month: 2592000000, year: 31536000000 }[rel[1]];
    if (Number.isFinite(amount) && unitMs) return new Date(now - amount * unitMs).toISOString();
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/** Autos and Car Talk 版块帖子 → 统一市场信号 items[]（forum_post，NG/en）。 */
export function buildAutosMarketItems(posts) {
  const out = [];
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || typeof post !== 'object') continue;
    const title = typeof post.title === 'string' ? post.title.replace(/\s+/g, ' ').trim() : '';
    const excerpt = typeof post.excerpt === 'string' ? post.excerpt.replace(/\s+/g, ' ').trim() : '';
    if (!post.url && !title) continue;
    const text = [title, excerpt].filter(Boolean).join(' — ').slice(0, 2000);
    const vehicle = parseMarketVehicleFields(text);
    const price = extractMarketPrice(text, 'NGN');
    const relation = inferMarketRelation(text);
    const url = typeof post.url === 'string' && post.url.trim() !== '' ? post.url.trim() : null;
    out.push({
      site: 'autosandcartalk',
      sourceType: 'forum_post',
      url,
      postedAt: parseMarketPostedAt(post.postedAt),
      authorName: typeof post.author === 'string' && post.author.trim() !== '' ? post.author.trim() : null,
      authorUrl: null,
      countryCode: 'NG',
      language: 'en',
      text,
      title: title || null,
      brand: vehicle.brand,
      model: vehicle.model,
      year: vehicle.year,
      price: price.amount,
      currency: price.amount === null ? null : price.currency,
      condition: detectMarketCondition(text),
      relationType: relation.relationType,
      confidence: relation.confidence,
      evidenceUrl: url,
      raw: {
        author: typeof post.author === 'string' ? post.author : null,
        excerpt: excerpt || null,
        postedAtText: typeof post.postedAt === 'string' ? post.postedAt : null,
      },
    });
  }
  return out;
}
