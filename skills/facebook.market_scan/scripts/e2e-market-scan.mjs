#!/usr/bin/env node
// 单帖端到端校验：用 runner 同款 Chrome 打开帖子，截图 + 导出 skill 抽取结果，
// 再做 DOM 对照断言，生成 HTML 报告供人工看图核对。
//
//   node scripts/e2e-market-scan.mjs <postUrl> [postUrl...]
// 输出：/tmp/market-scan-e2e-<timestamp>/{report.html,*.png,*.json}
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchPlainChrome } from '../../../../automation/sidecar/src/chrome.mjs';
import { extractPostPage } from '../src/skill.mjs';

const urls = process.argv.slice(2);
if (urls.length === 0) {
  console.error('usage: e2e-market-scan.mjs <postUrl> [...]');
  process.exit(2);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join('/tmp', `market-scan-e2e-${stamp}`);
mkdirSync(outDir, { recursive: true });

const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
const slug = (u, i) => `${String(i + 1).padStart(2, '0')}-${u.match(/posts\/(\d+)/)?.[1] ?? 'post'}`;
const results = [];

const handle = await launchPlainChrome({
  profileDir: `${process.env.HOME}/.ops/profiles/facebook-main`,
  headless: false,
  startupUrl: 'about:blank',
});
const page = handle.context.pages()[0] ?? await handle.context.newPage();

for (const [index, url] of urls.entries()) {
  const id = slug(url, index);
  const row = { url, id, checks: {}, errors: [] };
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    row.finalUrl = page.url();
    const targetId = url.match(/\/posts\/(\d+)/)?.[1] ?? null;
    const extracted = await page.evaluate(extractPostPage, { targetId });
    row.extracted = extracted;
    // DOM 基准：目标帖的正文、头部作者、评论计数文案。
    row.dom = await page.evaluate((tid) => {
      const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const arts = [...document.querySelectorAll('[role="article"]')].filter((a) => !a.parentElement?.closest('[role="article"]'));
      const article = tid
        ? arts.find((a) => [...a.querySelectorAll('a[href]')].some((x) => String(x.getAttribute('href') || '').includes(tid))) ?? null
        : arts[0] ?? null;
      if (!article) return null;
      const isProfile = (href) => /(?:profile\.php\?id=\d+|\/groups\/\d+\/user\/\d+)/.test(String(href || ''));
      const header = [...article.querySelectorAll('[data-ad-rendering-role="profile_name"] a[href], h2 a[href], h3 a[href], h4 a[href], strong a[href]')]
        .find((a) => isProfile(a.getAttribute('href'))) ?? null;
      const countNode = [...article.querySelectorAll('span,div,a')].find((n) => /^\d[\d,\.]*\s*(comments?|条评论)$/i.test(clean(n.innerText)));
      return {
        text: clean(article.innerText).slice(0, 2000),
        authorHref: header?.getAttribute('href') ?? null,
        authorName: clean(header?.innerText) || null,
        commentCountText: countNode ? clean(countNode.innerText) : null,
      };
    }, targetId);
    const png = path.join(outDir, `${id}.png`);
    // 截视口而不是单张图片：要能同时看到作者、正文和评论数。
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await page.screenshot({ path: png });
    row.screenshot = png;

    const ex = extracted ?? {};
    row.checks.textVisible = Boolean(norm(ex.text).slice(0, 80) && norm(row.dom?.text).includes(norm(ex.text).slice(0, 80)));
    row.checks.authorVisibleInPost = Boolean(
      ex.authorName && row.dom?.text && norm(row.dom.text).slice(0, 160).includes(norm(ex.authorName)),
    );
    row.checks.permalinkMatchesTarget = !ex.permalink || String(ex.permalink).includes(url.match(/posts\/(\d+)/)?.[1] ?? '');
    if (!row.checks.textVisible) row.errors.push('extracted text is not the first article text');
    if (!row.checks.authorVisibleInPost) row.errors.push(`author not visible at top of target post: extracted=${ex.authorName ?? '-'}`);
    if (!row.checks.permalinkMatchesTarget) row.errors.push('page permalink does not belong to target post');
  } catch (error) {
    row.errors.push(String(error?.message ?? error));
  }
  writeFileSync(path.join(outDir, `${id}.json`), JSON.stringify(row, null, 2));
  results.push(row);
}

await handle.close();

const esc = (v) => String(v ?? '-').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const html = `<!doctype html><meta charset="utf-8"><title>market_scan e2e</title>
<style>body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:24px;max-width:1200px}
.card{border:1px solid #ddd;border-radius:8px;padding:16px;margin:20px 0}img{max-width:100%;border:1px solid #eee}
code{background:#f5f5f5;padding:2px 4px;border-radius:4px}.ok{color:#16a34a}.bad{color:#dc2626}pre{white-space:pre-wrap;background:#fafafa;padding:12px}</style>
<h1>market_scan 单帖端到端校验</h1><p>生成时间：${esc(new Date().toISOString())}</p>
${results.map((r) => `<div class="card"><h2>${esc(r.url)}</h2>
<p>${Object.entries(r.checks).map(([k, v]) => `<span class="${v ? 'ok' : 'bad'}">${v ? 'PASS' : 'FAIL'} ${esc(k)}</span>`).join(' · ')}</p>
${r.errors.length ? `<p class="bad">${esc(r.errors.join('; '))}</p>` : '<p class="ok">全部检查通过</p>'}
<img src="${esc(path.basename(r.screenshot))}" alt="screenshot">
<pre>抽取：${esc(JSON.stringify({ authorName: r.extracted?.authorName, authorHref: r.extracted?.authorHref, postedAt: r.extracted?.postedAt, permalink: r.extracted?.permalink, text: String(r.extracted?.text ?? '').slice(0, 600) }, null, 2))}

DOM：${esc(JSON.stringify({ authorName: r.dom?.authorName, authorHref: r.dom?.authorHref, commentCountText: r.dom?.commentCountText, text: String(r.dom?.text ?? '').slice(0, 600) }, null, 2))}</pre></div>`).join('')}`;
writeFileSync(path.join(outDir, 'report.html'), html);
console.log(JSON.stringify({ outDir, results: results.map((r) => ({ url: r.url, checks: r.checks, errors: r.errors })) }, null, 2));
