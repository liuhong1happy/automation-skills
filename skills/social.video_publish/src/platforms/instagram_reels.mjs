// Instagram Reels 上传参数（best-effort）。
//
// Instagram 的创建流程是：首页「新帖子」→ 选择 Reel → 上传视频 → 裁剪/编辑
// → 写说明 → 分享。入口和弹窗文案会随语言/版本变化，选择器集中在本文件。

export const config = {
  id: 'instagram_reels',
  label: 'Instagram Reels',
  uploadUrl: 'https://www.instagram.com/',
  captionMax: 2200,
  // 点击发布后页面上任何新出现的 /p/ 链接都可能是信息流里的别人帖子，不能作为发布凭证。
  allowHrefScan: false,
  videoExtensions: ['.mp4', '.mov', '.m4v', '.webm'],
  maxAdvanceSteps: 4,
  timings: {
    afterNavMs: 6000,
    uploadWaitMs: 20000,
    captionWaitMs: 20000,
    publishReadyMs: 15000,
    // 2026-12 实测：点「分享」后弹窗会停在「正在分享」约 45–50 秒（视频转码），
    // 30 秒的确认窗口必然超时并误报 post_unknown，至少给到 2 分钟。
    confirmMs: 120000,
  },
  loginPathPatterns: [
    /^\/(?:accounts\/login|accounts\/emailsignup|challenge|checkpoint)(?:[/?#]|$)/i,
  ],
  loginTextPatterns: [
    /log in to instagram/i,
    /登录 instagram/i,
    /登录以继续/i,
  ],
  selectors: {
    createEntry: [
      'a[aria-label="新帖子"]',
      'a[aria-label="New post"]',
      'svg[aria-label="新帖子"]',
      'svg[aria-label="New post"]',
      // 2026-12 实测（liuhong3398 中文界面）：左栏创建入口图标 svg aria-label 是「帖子」，
      // 点击后弹「创建新帖子」对话框（加载约 5s，出现 file input），没有「新帖子」文案。
      'svg[aria-label="帖子"]',
      'svg[aria-label="Posts"]',
      'div[role="button"]:has-text("创建")',
      'div[role="button"]:has-text("Create")',
    ],
    reelOption: [
      'div[role="dialog"] div[role="button"]:has-text("Reel")',
      'div[role="dialog"] span:has-text("Reel")',
      'div[role="dialog"] div[role="button"]:has-text("短视频")',
      'text=Reel',
    ],
    fileInput: [
      'div[role="dialog"] input[type="file"][accept*="video"]',
      'input[type="file"][accept*="video"]',
      'div[role="dialog"] input[type="file"]',
      'input[type="file"]',
    ],
    uploadTrigger: [
      'div[role="dialog"] button:has-text("选择")',
      'div[role="dialog"] button:has-text("Select")',
    ],
    caption: [
      // 2026-11 新版：说明框是可编辑的 role=textbox，aria-label="添加配文…"。
      'div[role="dialog"] div[contenteditable="true"][role="textbox"][aria-label*="配文"]',
      'div[role="dialog"] div[contenteditable="true"][role="textbox"][aria-label*="caption" i]',
      'div[role="dialog"] div[contenteditable="true"][role="textbox"]',
      // 2026-12 复测：配文框不一定带 role=textbox，只认 contenteditable + aria-label。
      'div[role="dialog"] div[contenteditable="true"][aria-label*="配文"]',
      'div[role="dialog"] div[contenteditable="true"][aria-label*="caption" i]',
      'div[role="dialog"] div[contenteditable="true"]',
      'div[role="dialog"] textarea[aria-label*="写说明"]',
      'div[role="dialog"] textarea[aria-label*="说明"]',
      'div[role="dialog"] div[contenteditable="true"][aria-label*="说明"]',
      'div[role="dialog"] textarea',
    ],
    advance: [
      // 新版向导用「继续」：裁剪 → 编辑 → 配文/分享。
      'div[role="dialog"] div[role="button"]:has-text("继续")',
      'div[role="dialog"] button:has-text("继续")',
      'div[role="dialog"] div[role="button"]:has-text("Continue")',
      'div[role="dialog"] button:has-text("Continue")',
      'div[role="dialog"] div[role="button"]:has-text("下一步")',
      'div[role="dialog"] button:has-text("下一步")',
      'div[role="dialog"] div[role="button"]:has-text("Next")',
      'div[role="dialog"] button:has-text("Next")',
    ],
    publish: [
      'div[role="dialog"] div[role="button"]:has-text("分享")',
      'div[role="dialog"] button:has-text("分享")',
      'div[role="dialog"] div[role="button"]:has-text("Share")',
      'div[role="dialog"] button:has-text("Share")',
    ],
    publishConfirm: [],
    // 编辑页的封面上传是 best-effort；找不到图片 input 就跳过。
    coverInput: [
      'div[role="dialog"] input[type="file"][accept*="image"]',
    ],
    checkpoint: [
      'form[action*="challenge"]',
      'input[name="security_code"]',
      '#challenge',
    ],
  },
  successUrlPatterns: [
    /^\/reel\/[^/]+/,
    /^\/reels\/[^/]+/,
    /^\/p\/[^/]+/,
  ],
  successTextPatterns: [
    /reel (?:has been |was )?shared/i,
    /post (?:has been |was )?shared/i,
    /已分享/,
    /Reel 已分享/,
  ],
};

// 2026-12 起，登录态还在时首页可能先弹「继续 / 使用其他主页」的账号选择页，
// 而不是直接进信息流；页面也可能空白十几秒才渲染。只等「新帖子」15 秒会误判
// 成未登录/无入口，所以这里统一等到真正进到信息流。
const accountChooserMarkers = ['text=使用其他主页', 'text=Use another profile'];
const continueButtons = [
  'button:has-text("继续")',
  'div[role="button"]:has-text("继续")',
  'button:has-text("Continue")',
  'div[role="button"]:has-text("Continue")',
];
const HOME_WAIT_MS = 45000;

async function waitForHome({ page, firstVisible, sleep, log }) {
  const end = Date.now() + HOME_WAIT_MS;
  let reloaded = false;
  while (Date.now() < end) {
    const create = await firstVisible(page, config.selectors.createEntry, 300);
    if (create) return create;

    for (const marker of accountChooserMarkers) {
      const count = await page.locator(marker).count().catch(() => 0);
      if (count === 0) continue;
      const button = await firstVisible(page, continueButtons, 1000);
      if (button) {
        await button.click({ timeout: 8000 }).catch(() => {});
        log('info', 'Instagram account chooser: continued into the session');
        await sleep(4000);
      }
      break;
    }

    // 空白页多半是这次导航没渲染出来；等一会儿刷新一次再继续等。
    if (!reloaded && Date.now() > end - HOME_WAIT_MS + 20000) {
      reloaded = true;
      const empty = await page.evaluate(() => (document.body.innerText || '').trim().length === 0).catch(() => false);
      if (empty) {
        log('info', 'Instagram home stayed blank; reloading once');
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await sleep(4000);
      }
    }
    await sleep(750);
  }
  return null;
}

/**
 * Instagram 先点首页「新帖子」。
 *
 * 2026-11 的界面已经不再弹「Post / Reel」二选一：点开就是「创建新帖子」，
 * 直接给一个接收图片/视频的 file input，视频会被当作 Reel 处理。所以先看
 * 对话框里有没有 file input；只有在还是旧版二选一界面时才去点 Reel。
 */
export async function prepare({ page, firstVisible, sleep, log }) {
  const create = await waitForHome({ page, firstVisible, sleep, log });
  if (!create) throw new Error('Instagram create entry not found');
  await create.click({ timeout: 8000 });
  await sleep(2500);

  // 对话框要等接口返回才渲染，2.5 秒经常还不够；最多再等 15 秒。
  let dialogInputCount = 0;
  for (let i = 0; i < 30; i++) {
    dialogInputCount = await page
      .locator('div[role="dialog"] input[type="file"]')
      .count()
      .catch(() => 0);
    if (dialogInputCount > 0) break;
    await sleep(500);
  }
  if (dialogInputCount > 0) {
    log('info', 'Instagram composer opened with file input (new UI)');
    return;
  }

  const reel = await firstVisible(page, config.selectors.reelOption, 8000);
  if (!reel) throw new Error('Instagram Reel option not found');
  await reel.click({ timeout: 8000 });
  log('info', 'Instagram Reel option selected');
  await sleep(2500);
}


/**
 * 发布确认兜底：Instagram 的“已分享”提示经常在弹窗里一闪而过，30 秒轮询抓不到。
 * 直接打开自己的主页，取最新一条帖子；只要不是提交前就存在的链接，就认定本次发布。
 */
async function currentUsername(page) {
  return page.evaluate(async () => {
    try {
      const response = await fetch('https://www.instagram.com/api/v1/accounts/edit/web_form_data/', {
        headers: { 'x-ig-app-id': '936619743392459' },
        credentials: 'include',
      });
      const payload = await response.json().catch(() => null);
      const name = payload?.form_data?.username;
      if (name) return name;
    } catch {
      // 回退到 DOM。
    }
    const anchors = [...document.querySelectorAll('a[href]')];
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') || '';
      // 个人主页链接形如 "/liuhong3398/"；排除 /reel/、/p/、/explore/ 等固定路径。
      const match = href.match(/^\/([A-Za-z0-9._]{2,30})\/?$/);
      if (match && !['explore', 'reels', 'direct', 'accounts', 'stories', 'about', 'legal'].includes(match[1])) {
        return match[1];
      }
    }
    return null;
  }).catch(() => null);
}

async function profilePostHrefs(page) {
  return page.evaluate(() => [...document.querySelectorAll('a[href*="/p/"], a[href*="/reel/"]')]
    .map((anchor) => {
      try { return new URL(anchor.getAttribute('href'), location.origin).href; } catch { return null; }
    })
    .filter(Boolean));
}

/**
 * 发布前记录主页已有帖子，供 verifyPublished 判断「哪条是这次新发的」。
 * 新建一个标签页抓主页，不能动正在编辑/上传的弹窗页面。
 */
export async function captureBaseline({ page, sleep, log }) {
  try {
    const username = await currentUsername(page);
    if (!username || typeof page.context !== 'function') return null;
    const tab = await page.context().newPage();
    try {
      await tab.goto(`https://www.instagram.com/${username}/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      let hrefs = [];
      for (let i = 0; i < 10 && hrefs.length === 0; i += 1) {
        await sleep(1500);
        hrefs = await profilePostHrefs(tab).catch(() => []);
      }
      log('info', `Instagram baseline profile ${username}: ${hrefs.length} existing post link(s)`);
      return { profileUsername: username, profileHrefs: new Set(hrefs) };
    } finally {
      await tab.close().catch(() => {});
    }
  } catch (error) {
    log('warn', `Instagram baseline capture failed: ${error?.message ?? error}`);
    return null;
  }
}

/**
 * 发布确认兜底：分享后弹窗可能停在「正在分享」较久，且信息流里新出现的 /p/ 链接
 * 不是我们的帖子（2026-12 实测误把别人的帖子当成了发布结果）。所以只认自己主页上
 * 相对「发布前基线」新增的帖子链接；没有基线时不放行，交给服务端按 post_unknown 处理。
 */
export async function verifyPublished({ page, before, sleep, log }) {
  const username = before?.profileUsername || await currentUsername(page);
  if (!username) {
    log('warn', 'Instagram profile verification: username not available');
    return null;
  }
  const baseline = before?.profileHrefs instanceof Set ? before.profileHrefs : null;
  if (!baseline) {
    log('warn', 'Instagram profile verification: no baseline captured; cannot tell which post is new');
    return null;
  }
  await page.goto(`https://www.instagram.com/${username}/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  }).catch(() => {});
  // 主页首屏渲染 + 分享转码完成需要时间：最多等 90s，每 16s 刷新一次。
  let href = null;
  for (let i = 0; i < 45 && !href; i += 1) {
    await sleep(2000);
    const hrefs = await profilePostHrefs(page).catch(() => []);
    href = hrefs.find((h) => !baseline.has(h)) ?? null;
    if (!href && i > 0 && i % 8 === 0) {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
  }
  if (!href) {
    log('warn', 'Instagram profile verification: no new post link on profile');
    return null;
  }
  log('info', `Instagram profile verification: ${href}`);
  return { postUrl: href, successSignal: 'profile', verifiedBy: 'profile' };
}

/** Instagram 点击分享后通常没有二次确认。 */
export async function confirmPublish() {}
