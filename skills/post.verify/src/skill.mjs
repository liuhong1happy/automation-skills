// skill: post.verify@0.1.0
//
// 运营终端侧的已发布帖子回查：用本机持久 Chrome profile（accountRef）打开帖子 URL，
// 返回 HTTP 状态、最终 URL、标题、正文片段以及 Cloudflare/登录墙标记，供服务端
// publishcheck 判定 live / missing / unreachable。只读，不提交任何表单。

export const id = 'post.verify';
export const version = '0.1.1';

const TIMEOUT_MIN = 5000;
const TIMEOUT_MAX = 120000;
const TIMEOUT_DEFAULT = 60000;
const SETTLE_MS = 2500;
const CHALLENGE_WAIT_MS = 12000;
const SNIPPET_CHARS = 2000;

const CHALLENGE_RE = /just a moment|checking your browser|verify you are human|attention required|cf-browser-verification|cf-chl-|ddos-guard|正在进行安全验证|请稍候|安全验证|不是自动程序|ray id:/i;
const LOGIN_WALL_RE = /you must be logged in|please log ?in|login required|sign in to continue|you are not logged in|you need to (?:be logged in|log ?in)/i;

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

function normalizeParams(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!url) throw { code: 'invalid_params', message: 'url is required' };
  const accountRef = typeof input.accountRef === 'string' && input.accountRef.trim() !== ''
    ? input.accountRef.trim()
    : '';
  let headless;
  if (typeof input.headless === 'boolean') {
    headless = input.headless;
  } else {
    // Nairaland runs Cloudflare Turnstile that blocks headless real Chrome;
    // its publish/board skills already use headed Chrome, so default to headed
    // for nairaland.com and headless everywhere else.
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch { /* invalid url handled later */ }
    headless = !host.endsWith('nairaland.com');
  }
  return {
    url,
    accountRef,
    headless,
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
  };
}

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响回查。
  }
}

function progress(ctx, pct, note) {
  try {
    ctx.progress?.(pct, note);
  } catch {
    // 进度上报失败不影响回查。
  }
}

function sleep(sdk, signal, ms) {
  const wait = new Promise((resolve) => setTimeout(resolve, ms));
  return sdk.abortable(wait, signal);
}

function looksLikeChallenge(title, text) {
  return CHALLENGE_RE.test(`${title}\n${text}`);
}

function looksLikeLoginWall(finalUrl, title, text) {
  if (LOGIN_WALL_RE.test(`${title}\n${text}`)) return true;
  try {
    const path = new URL(finalUrl).pathname.toLowerCase();
    if (/^\/(?:login|signin|sign-in|auth\/login)(?:\/|$)/.test(path)) return true;
  } catch {
    // 忽略非法 URL。
  }
  return false;
}

export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  const signal = ctx.signal;
  const started = Date.now();

  let normalized;
  try {
    normalized = normalizeParams(params);
  } catch (error) {
    throw new sdk.SkillError('invalid_params', error?.message ?? 'invalid params');
  }
  const { url, accountRef, headless, timeoutMs } = normalized;

  try {
    await sdk.abortable(sdk.assertPublicHttpUrl(url), signal);
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('url_not_allowed', `url rejected: ${error?.message ?? error}`);
  }

  const profileRef = accountRef || 'facebook-main';
  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir(profileRef);
  } catch (error) {
    throw new sdk.SkillError('browser_launch_failed', `prepare profile failed: ${error?.message ?? error}`);
  }
  log(ctx, 'info', `post.verify start url=${url} profile=${profileRef} headless=${headless}`);
  progress(ctx, 10, 'launching browser');

  let launcher = null;
  let launchPromise = null;
  try {
    launchPromise = sdk.launchChrome({ profileDir, headless });
    launchPromise.then(
      (late) => {
        if (signal?.aborted) {
          try { late?.close?.(); } catch { /* 补关失败不影响结果 */ }
        }
      },
      () => {},
    );
    try {
      launcher = await sdk.abortable(launchPromise, signal);
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      throw new sdk.SkillError('browser_launch_failed', `failed to launch Chrome: ${error?.message ?? error}`);
    }
    const page = launcher?.page ?? launcher?.context?.pages?.()[0];
    if (!page) throw new sdk.SkillError('browser_launch_failed', 'launchChrome returned no page');

    progress(ctx, 35, 'navigating');
    let httpStatus = null;
    let navigationError = null;
    try {
      const response = await sdk.abortable(
        page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
        signal,
      );
      if (response && typeof response.status === 'function') {
        httpStatus = response.status();
      }
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
      navigationError = String(error?.message ?? error);
      log(ctx, 'warn', `navigation error: ${navigationError}`);
    }

    const readSnapshot = async () => sdk.abortable(
      page.evaluate((maxChars) => ({
        finalUrl: location.href,
        title: document.title || '',
        text: (document.body?.innerText || '').slice(0, maxChars),
      }), SNIPPET_CHARS),
      signal,
    );

    await sleep(sdk, signal, SETTLE_MS);
    let snapshot = { finalUrl: url, title: '', text: '' };
    try {
      snapshot = await readSnapshot();
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }

    // Cloudflare 挑战页等一会儿再看一次，给已验证 profile 自动通过的机会
    // （403 的挑战页也可能由 JS 跳转成正常帖子页）；通过后重新导航一次拿到真实状态码。
    if (looksLikeChallenge(snapshot.title, snapshot.text)) {
      let cleared = false;
      const deadline = Date.now() + CHALLENGE_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(sdk, signal, 1500);
        try {
          snapshot = await readSnapshot();
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          break;
        }
        if (!looksLikeChallenge(snapshot.title, snapshot.text)) {
          cleared = true;
          break;
        }
      }
      if (cleared) {
        try {
          const resp = await sdk.abortable(
            page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }),
            signal,
          );
          if (resp && typeof resp.status === 'function') httpStatus = resp.status();
          await sleep(sdk, signal, 800);
          snapshot = await readSnapshot();
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          log(ctx, 'warn', `post-challenge reload failed: ${error?.message ?? error}`);
        }
      }
    }

    progress(ctx, 90, 'classifying');
    const challenge = looksLikeChallenge(snapshot.title, snapshot.text);
    const loginWall = !challenge && looksLikeLoginWall(snapshot.finalUrl || url, snapshot.title, snapshot.text);
    const tookMs = Date.now() - started;
    log(ctx, 'info', `post.verify done status=${httpStatus} challenge=${challenge} loginWall=${loginWall} tookMs=${tookMs}`);
    progress(ctx, 100, 'done');

    return {
      url,
      finalUrl: snapshot.finalUrl || url,
      httpStatus,
      pageTitle: snapshot.title || '',
      textSnippet: snapshot.text || '',
      challenge,
      loginWall,
      navigationError,
      tookMs,
    };
  } finally {
    if (launcher) {
      try {
        await launcher.close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
