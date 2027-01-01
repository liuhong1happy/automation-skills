// Facebook Reels 上传参数（best-effort）。
//
// Facebook 的 Reels 编辑器是内部组件，选择器随时会变。这里只依赖稳定结构
// （input[type=file]、contenteditable、精确按钮文案），改版后优先只改本文件。
// 账号需要已登录，并且是目标主页的管理员/编辑；当前 URL 是通用 reels/create，
// 发到哪个主页/个人身份由 profile 里的当前身份决定。

export const config = {
  id: 'facebook_reels',
  label: 'Facebook Reels',
  uploadUrl: 'https://www.facebook.com/reels/create/',
  captionMax: 2200,
  videoExtensions: ['.mp4', '.mov', '.m4v', '.webm'],
  maxAdvanceSteps: 4,
  timings: {
    afterNavMs: 5000,
    uploadWaitMs: 20000,
    captionWaitMs: 20000,
    publishReadyMs: 15000,
    confirmMs: 90000,
  },
  loginPathPatterns: [
    /^\/(?:login|checkpoint|recover|two_step_verification)(?:[/?#]|$)/i,
  ],
  loginTextPatterns: [
    /log in to facebook/i,
    /you must log in/i,
    /登录 facebook/i,
    /登录以继续/i,
  ],
  selectors: {
    fileInput: [
      'div[role="dialog"] input[type="file"][accept*="video"]',
      'input[type="file"][accept*="video"]',
      'div[role="dialog"] input[type="file"]',
      'input[type="file"]',
    ],
    uploadTrigger: [
      'div[role="button"]:has-text("上传")',
      'div[role="button"]:has-text("Upload")',
      'button:has-text("上传")',
      'text=添加视频',
    ],
    caption: [
      'div[contenteditable="true"][aria-label*="描述"]',
      'div[contenteditable="true"][aria-label*="description" i]',
      'div[contenteditable="true"][aria-label*="Say something" i]',
      'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][role="textbox"]',
    ],
    advance: [
      'div[role="button"]:has-text("下一页")',
      'button:has-text("下一页")',
      'div[role="button"]:has-text("Next")',
      'button:has-text("Next")',
    ],
    publish: [
      // 注意：Share 页有 “Post audience” 等 div[role=button] 也包含 Post 字样，
      // 必须先按 aria-label / 精确文本匹配真正的发布按钮，不能用宽泛 :has-text("Post")。
      'div[role="button"][aria-label="Post"]',
      'div[role="button"][aria-label="Publish"]',
      'div[role="button"][aria-label="发布"]',
      'div[role="button"][aria-label="發佈"]',
      'button[aria-label="Post"]',
      'button[aria-label="Publish"]',
      'button[aria-label="发布"]',
      'div[role="button"]:text-is("Post")',
      'button:text-is("Post")',
      'div[role="button"]:text-is("Publish")',
      'button:text-is("Publish")',
      'div[role="button"]:text-is("发布")',
      'button:text-is("发布")',
      'div[role="button"]:text-is("Share")',
      'button:text-is("Share")',
      '[aria-label="Publish"]',
      '[aria-label="Post"]',
    ],
    publishConfirm: [],
    // Facebook 目前没有稳定的封面上传入口；coverPath 会被忽略并记日志。
    coverInput: [],
    checkpoint: [
      'form[action*="checkpoint"]',
      'input[name="approvals_code"]',
      '#checkpoint',
      '[data-testid="checkpoint"]',
    ],
  },
  successUrlPatterns: [
    /^\/reel\/[^/]+/,
    /^\/reels\/(?!create(?:\/|$))[^/]+/,
    /^\/videos\/[^/]+/,
    // 主页 Reels 可能是 /<page>/reels/<id> 或 /<page>/videos/<id>。
    /^\/[^/]+\/reels?\/[^/]+/,
    /^\/[^/]+\/videos\/[^/]+/,
    /^\/share\/r\/[^/]+/,
  ],
  successTextPatterns: [
    /reel (?:has been |was )?(?:published|posted|shared)/i,
    /your reel is being published/i,
    /publishing your reel/i,
    /已发布/,
    /Reel 已发布/,
  ],
};

/** Facebook 不需要额外的前置点击。 */
export async function prepare() {}

/**
 * 新版 Reels 编辑器在填完文案后还有一步或两步向导（Next），
 * 发布按钮在最后一页；这里循环点 Next 直到出现 Publish/Post，或没有 Next。
 */
export async function afterCaption({ page, firstVisible, sleep, log }) {
  for (let step = 0; step < 4; step += 1) {
    const publish = await firstVisible(page, config.selectors.publish, 800);
    if (publish) return;
    const next = await firstVisible(page, config.selectors.advance, 2500);
    if (!next) return;
    try {
      await next.click({ timeout: 6000 });
    } catch {
      await next.evaluate((el) => el.click()).catch(() => {});
    }
    log('info', `facebook reels: clicked Next (step ${step + 1})`);
    await sleep(3000);
  }
}

/** Facebook 点击发布后通常没有二次确认。 */
export async function confirmPublish() {}

const REEL_URL_RE = /https?:\/\/(?:www\.|m\.)?facebook\.com\/reel\/(\d+)/i;

async function collectOwnReelUrls(page) {
  const raw = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
    .map((a) => a.href)
    .filter((h) => /\/reel\/\d+/i.test(h)));
  const urls = [];
  for (const href of raw) {
    const m = REEL_URL_RE.exec(href);
    if (!m) continue;
    const clean = `https://www.facebook.com/reel/${m[1]}`;
    if (!urls.includes(clean)) urls.push(clean);
  }
  return urls;
}

/** 发布前在独立标签页读取主页 Reels 列表作为基线，避免把旧 Reel 误判成刚发布的作品。 */
export async function captureBaseline({ page, sleep, log }) {
  let extra = null;
  try {
    const cookies = await page.context().cookies();
    const profileId = cookies.find((c) => c.name === 'c_user')?.value;
    if (!profileId) return null;
    extra = await page.context().newPage();
    await extra.goto(`https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}&sk=reels_tab`, {
      waitUntil: 'domcontentloaded', timeout: 45000,
    });
    await sleep(5000);
    const baselineReelUrls = await collectOwnReelUrls(extra);
    log('info', `facebook reels baseline: ${baselineReelUrls.length} reel(s)`);
    return { fbProfileId: profileId, baselineReelUrls };
  } catch (error) {
    log('warn', `facebook reels baseline failed: ${error?.message ?? error}`);
    return null;
  } finally {
    try { await extra?.close(); } catch { /* ignore */ }
    try { await page.bringToFront(); } catch { /* ignore */ }
  }
}

/** 点击发布后回查个人主页 Reels 标签页：出现基线里没有的新 Reel 即视为发布成功。 */
export async function verifyPublished({ page, before, sleep, log }) {
  if (!before?.fbProfileId) return null;
  const baseline = new Set(before.baselineReelUrls || []);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await sleep(attempt === 0 ? 6000 : 6000);
    let extra = null;
    try {
      extra = await page.context().newPage();
      await extra.goto(`https://www.facebook.com/profile.php?id=${encodeURIComponent(before.fbProfileId)}&sk=reels_tab`, {
        waitUntil: 'domcontentloaded', timeout: 45000,
      });
      await sleep(5000);
      const urls = await collectOwnReelUrls(extra);
      const fresh = urls.find((u) => !baseline.has(u));
      if (fresh) {
        log('info', `facebook reels publish verified via profile reels tab: ${fresh}`);
        return { postUrl: fresh, verifiedBy: 'reels_tab' };
      }
    } catch (error) {
      log('warn', `facebook reels verify attempt ${attempt + 1} failed: ${error?.message ?? error}`);
    } finally {
      try { await extra?.close(); } catch { /* ignore */ }
    }
  }
  return null;
}

