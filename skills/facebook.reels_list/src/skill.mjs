// facebook.reels_list@0.1.1：只读检查当前账号个人主页 Reels 列表。
export const id = 'facebook.reels_list';
export const version = '0.1.1';

const sleep = (ctx, ms) => ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  const p = params && typeof params === 'object' ? params : {};
  const accountRef = typeof p.accountRef === 'string' && p.accountRef.trim() ? p.accountRef.trim() : 'facebook-main';
  const limit = Number.isInteger(p.limit) && p.limit > 0 ? Math.min(p.limit, 100) : 20;
  const scrolls = Number.isInteger(p.scrolls) && p.scrolls >= 0 ? Math.min(p.scrolls, 10) : 3;
  const inspect = Number.isInteger(p.inspect) && p.inspect >= 0 ? Math.min(p.inspect, 10) : 0;
  const profileDir = sdk.ensureProfileDir(accountRef);
  let handle = null;
  try {
    handle = await sdk.abortable(sdk.launchChrome({ profileDir, headless: false }), signal);
    const page = handle.page ?? handle.context?.pages?.()[0] ?? await sdk.abortable(handle.context.newPage(), signal);
    await sdk.abortable(page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }), signal);
    await sleep(ctx, 3000);
    let profileId = typeof p.profileId === 'string' && p.profileId.trim() ? p.profileId.trim() : '';
    if (!profileId) {
      const cookies = await page.context().cookies();
      profileId = cookies.find((c) => c.name === 'c_user')?.value || '';
    }
    if (!profileId) throw new sdk.SkillError('need_human', 'Facebook profile 未登录（缺少 c_user cookie），请先登录');
    const url = `https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}&sk=reels_tab`;
    await sdk.abortable(page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }), signal);
    await sleep(ctx, 5000);
    for (let i = 0; i < scrolls; i += 1) {
      await sdk.abortable(page.mouse.wheel(0, 1400), signal).catch(() => {});
      await sleep(ctx, 1600);
    }
    const data = await sdk.abortable(page.evaluate(() => {
      const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const links = [...document.querySelectorAll('a[href]')].map((a) => ({
        href: a.href,
        label: clean(a.getAttribute('aria-label') || a.innerText || a.getAttribute('title')).slice(0, 120),
      })).filter((x) => /\/reel\/|\/reels\/|\/videos\//i.test(x.href) && !/\/reels?\/create/i.test(x.href));
      return {
        url: location.href,
        title: document.title,
        text: clean(document.body?.innerText || '').slice(0, 2500),
        links,
      };
    }), signal);
    const seen = new Set();
    const reels = [];
    for (const l of data.links || []) {
      const href = String(l.href || '').replace(/\?.*$/, '');
      if (!href || seen.has(href)) continue;
      seen.add(href);
      reels.push({ href, label: l.label || '' });
      if (reels.length >= limit) break;
    }
    const detail = [];
    for (let i = 0; i < Math.min(inspect, reels.length); i += 1) {
      const href = reels[i].href;
      if (!/\/reel\/[^/]+/.test(href)) continue;
      try {
        await sdk.abortable(page.goto(href, { waitUntil: 'domcontentloaded', timeout: 45000 }), signal);
        await sleep(ctx, 4000);
        const info = await sdk.abortable(page.evaluate(() => {
          const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
          const timeEls = [...document.querySelectorAll('a[href] span, time, abbr')].map((el) => clean(el.innerText)).filter((t) => /\d{4}|ago|小时前|分钟前|昨天|月|日/.test(t)).slice(0, 5);
          return { url: location.href, title: document.title, text: clean(document.body?.innerText || '').slice(0, 1200), timeHints: timeEls };
        }), signal);
        detail.push({ href, ...info });
      } catch (error) {
        detail.push({ href, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
    return {
      status: 'ok',
      accountRef,
      profileId,
      url: data.url,
      title: data.title,
      totalReels: reels.length,
      reels,
      detail,
      text: data.text,
      checkedAt: new Date().toISOString(),
    };
  } finally {
    try { await handle?.close?.(); } catch { /* ignore */ }
  }
}
