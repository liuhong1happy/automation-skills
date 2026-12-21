// 通过本机持久 Chrome profile 的 Gmail 网页登录态读取激活/确认邮件。
//
// 前提：操作人已用 `ops-runner login --account gmail-main --url https://mail.google.com/`
// 在该 profile 里登录 Gmail（或对应的 profile 名由 gmailProfile 参数指定）。
// 本模块只读邮件并返回确认链接/验证码，不打印邮件正文，不碰 Gmail 账号密码。

import {
  extractActivationCode,
  gmailSearchQueries,
  pickActivationLink,
} from './lib.mjs';

const GMAIL_URL = 'https://mail.google.com/mail/u/0/';
const NAV_TIMEOUT_MS = 45000;
const SEARCH_BOX_WAIT_MS = 20000;
const SEARCH_RESULT_WAIT_MS = 10000;
const MESSAGE_BODY_WAIT_MS = 10000;
const NO_RESULTS_RE = /找不到与您的搜索匹配|没有匹配的结果|did not match any|No messages matched|No results found|Aucun message|Aucun résultat|Keine (?:Nachrichten|Ergebnisse)|No se encontraron/i;
const ACTIVATION_HINT_RE = /confirm|confirmation|confirmer|activation|activer|activate|verify|vérifi|verifi|bienvenue|welcome|código|cadastro/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbort(sdk, error) {
  return Boolean(sdk?.AbortError && error instanceof sdk.AbortError)
    || error?.name === 'AbortError'
    || error?.code === 'aborted';
}

function checkAbort(signal, sdk) {
  if (signal?.aborted) {
    throw typeof sdk?.AbortError === 'function' ? new sdk.AbortError() : Object.assign(new Error('aborted'), { name: 'AbortError' });
  }
}

function log(ctx, level, message) {
  try {
    ctx.log?.(level, message);
  } catch {
    // 日志失败不影响主流程。
  }
}

async function waitSearchBox(page, sdk, signal, deadline) {
  const end = Math.min(deadline, Date.now() + SEARCH_BOX_WAIT_MS);
  for (;;) {
    checkAbort(signal, sdk);
    const url = page.url();
    if (/accounts\.google\.com|\/ServiceLogin/i.test(url)) {
      throw new sdk.SkillError(
        'gmail_not_logged_in',
        'Gmail 网页登录态 profile 未登录（被重定向到 Google 登录页）；'
          + '请先运行 ops-runner login --account gmail-main --url https://mail.google.com/ 并完成登录',
      );
    }
    const box = page.locator('input[name="q"]').first();
    let count = 0;
    try {
      count = await box.count();
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
    if (count > 0) return box;
    if (Date.now() >= end) break;
    await sdk.abortable(sleep(500), signal);
  }
  throw new sdk.SkillError(
    'gmail_not_logged_in',
    'Gmail 网页没有出现搜索框（可能未登录、会话过期或被 Google 拦截）；'
      + '请先在 gmail-main profile 里打开 https://mail.google.com/ 确认能进入收件箱',
  );
}

async function readMainText(page, sdk, signal) {
  try {
    return await sdk.abortable(
      page.evaluate(() => {
        const main = document.querySelector('div[role="main"]');
        return main ? (main.innerText || '') : (document.body?.innerText || '');
      }),
      signal,
    );
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    return '';
  }
}

async function runSearch(page, box, query, sdk, signal) {
  await sdk.abortable(
    box.click({ timeout: 5000 }).catch(() => {}),
    signal,
  );
  await sdk.abortable(box.fill(query, { timeout: 5000 }), signal);
  await sdk.abortable(box.press('Enter'), signal);
  // 有些带引号短语的查询不会触发搜索结果页跳转，页面仍停在收件箱（50 行旧邮件）。
  // 等 URL 进入 #search/ 才算提交成功，否则再按一次 Enter。
  let submitted = false;
  for (let i = 0; i < 15; i += 1) {
    if (/#search\//.test(page.url())) {
      submitted = true;
      break;
    }
    await sdk.abortable(sleep(200), signal);
  }
  if (!submitted) {
    await sdk.abortable(box.press('Enter'), signal);
  }
}

async function collectResultRows(page, sdk, signal, deadline) {
  // Gmail 是 SPA：按 Enter 后旧收件箱列表会短暂留在 DOM 里，直接数
  // tr.zA:visible 会把旧邮件当成搜索结果（曾把无结果误判为 50 封）。先等搜索结果渲染。
  await sdk.abortable(sleep(2200), signal);
  const end = Math.min(deadline, Date.now() + SEARCH_RESULT_WAIT_MS);
  for (;;) {
    checkAbort(signal, sdk);
    const text = await readMainText(page, sdk, signal);
    const rows = page.locator('tr.zA:visible');
    let count = 0;
    try {
      count = await rows.count();
    } catch (error) {
      if (isAbort(sdk, error)) throw error;
    }
    if (count > 0) {
      const sample = await sdk.abortable(
        page.evaluate(() => [...document.querySelectorAll('tr.zA')]
          .filter((tr) => tr.offsetParent !== null)
          .slice(0, 12)
          .map((tr) => (tr.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 400))),
        signal,
      );
      return { rows: sample, count };
    }
    if (NO_RESULTS_RE.test(text)) return { rows: [], count: 0 };
    if (Date.now() >= end) return { rows: [], count: 0 };
    await sdk.abortable(sleep(600), signal);
  }
}

function chooseRowIndex(rows, config) {
  if (!Array.isArray(rows) || rows.length === 0) return -1;
  const domain = (config?.domain || '').toLowerCase();
  const name = (config?.name || '').toLowerCase();
  const ranked = rows.map((text, index) => {
    const lower = String(text || '').toLowerCase();
    let score = 0;
    if (domain && lower.includes(domain)) score += 30;
    if (name && lower.includes(name)) score += 20;
    if (ACTIVATION_HINT_RE.test(lower)) score += 10;
    return { index, score };
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked[0].index;
}

async function readMessage(page, sdk, signal) {
  const end = Date.now() + MESSAGE_BODY_WAIT_MS;
  for (;;) {
    checkAbort(signal, sdk);
    const data = await sdk.abortable(
      page.evaluate(() => {
        const bodies = [...document.querySelectorAll('div.a3s')]
          .filter((el) => el.offsetParent !== null);
        if (bodies.length === 0) return null;
        const bodyEl = bodies[bodies.length - 1];
        const links = [...bodyEl.querySelectorAll('a[href]')].map((a) => ({
          href: a.getAttribute('href') || a.href || '',
          text: (a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        }));
        const text = (bodyEl.innerText || '').slice(0, 20000);
        const subjectEl = document.querySelector('h2.hP') || document.querySelector('h2');
        const fromEl = document.querySelector('span.gD') || document.querySelector('span[email]');
        return {
          text,
          links,
          subject: subjectEl ? (subjectEl.innerText || '').trim().slice(0, 200) : '',
          from: fromEl ? (fromEl.getAttribute('email') || fromEl.innerText || '').trim().slice(0, 160) : '',
        };
      }),
      signal,
    );
    if (data) return data;
    if (Date.now() >= end) return null;
    await sdk.abortable(sleep(500), signal);
  }
}

/**
 * 等待并读取站点发来的激活/确认邮件。
 *
 * @returns {Promise<null | {query: string, subject: string, from: string, link: string|null, linkText: string, code: string|null}>}
 */
export async function waitForActivationEmail({
  sdk,
  signal,
  ctx,
  profileDir,
  config,
  timeoutMs,
}) {
  const deadline = Date.now() + Math.max(5000, timeoutMs);
  let launcher;
  try {
    launcher = await sdk.launchChrome({ profileDir, headless: true });
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    throw new sdk.SkillError('browser_launch_failed', `failed to launch Gmail profile Chrome: ${error?.message ?? error}`);
  }
  try {
    const page = launcher.page;
    await sdk.abortable(
      page.goto(GMAIL_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }),
      signal,
    );
    const box = await waitSearchBox(page, sdk, signal, deadline);
    const queries = gmailSearchQueries(config);

    while (Date.now() < deadline) {
      checkAbort(signal, sdk);
      for (const query of queries) {
        if (Date.now() >= deadline) break;
        checkAbort(signal, sdk);
        try {
          await runSearch(page, box, query, sdk, signal);
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          continue;
        }
        const { rows, count } = await collectResultRows(page, sdk, signal, deadline);
        if (count === 0) continue;

        const index = chooseRowIndex(rows, config);
        if (index < 0) continue;
        log(ctx, 'info', `gmail: found ${count} candidate message(s), opening #${index + 1}`);
        try {
          await sdk.abortable(
            page.locator('tr.zA:visible').nth(index).click({ timeout: 8000 }),
            signal,
          );
        } catch (error) {
          if (isAbort(sdk, error)) throw error;
          continue;
        }
        const message = await readMessage(page, sdk, signal);
        if (!message) continue;
        const link = pickActivationLink(message.links, config);
        const code = extractActivationCode(message.text);
        if (link || code) {
          return {
            query,
            subject: message.subject,
            from: message.from,
            link: link?.href ?? null,
            linkText: link?.text ?? '',
            code,
          };
        }
        log(ctx, 'info', 'gmail: message opened but no activation link/code matched');
        // 回到搜索结果继续等下一封/下一轮。
        try {
          await sdk.abortable(box.click({ timeout: 3000 }), signal);
        } catch {
          // ignore
        }
      }
      await sdk.abortable(sleep(5000), signal);
    }
    return null;
  } catch (error) {
    if (isAbort(sdk, error)) throw error;
    if (error?.name === 'SkillError') throw error;
    throw new sdk.SkillError('gmail_read_failed', `读取 Gmail 激活邮件失败：${error?.message ?? error}`);
  } finally {
    try {
      await launcher?.close?.();
    } catch {
      // 关闭失败不影响结果。
    }
  }
}
