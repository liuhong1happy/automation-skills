// Instagram Reels 上传参数（best-effort）。
//
// Instagram 的创建流程是：首页「新帖子」→ 选择 Reel → 上传视频 → 裁剪/编辑
// → 写说明 → 分享。入口和弹窗文案会随语言/版本变化，选择器集中在本文件。

export const config = {
  id: 'instagram_reels',
  label: 'Instagram Reels',
  uploadUrl: 'https://www.instagram.com/',
  captionMax: 2200,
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
export async function verifyPublished({ page, before, sleep, log }) {
  // 2026-12 起 /api/v1/accounts/edit/web_form_data/ 经常不再返回 form_data，
  // 改从首页左侧导航里的个人主页链接取用户名。
  const username = await page.evaluate(async () => {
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
  if (!username) {
    log('warn', 'Instagram profile verification: username not available');
    return null;
  }
  await page.goto(`https://www.instagram.com/${username}/`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  }).catch(() => {});
  // 主页首屏渲染常常要 20–30 秒，固定 7 秒会误判「没有帖子链接」。
  let href = null;
  for (let i = 0; i < 20 && !href; i++) {
    await sleep(2000);
    href = await page.evaluate(() => {
      const anchor = document.querySelector('a[href*="/p/"], a[href*="/reel/"]');
      return anchor ? new URL(anchor.getAttribute('href'), location.origin).href : null;
    }).catch(() => null);
  }
  if (!href) {
    log('warn', 'Instagram profile verification: no post link on profile');
    return null;
  }
  if (before?.hrefs?.has?.(href)) {
    log('warn', 'Instagram profile verification: newest post predates this run');
    return null;
  }
  log('info', `Instagram profile verification: ${href}`);
  return { postUrl: href, successSignal: 'profile', verifiedBy: 'profile' };
}

/** Instagram 点击分享后通常没有二次确认。 */
export async function confirmPublish() {}
