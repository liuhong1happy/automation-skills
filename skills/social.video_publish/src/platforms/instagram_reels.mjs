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
    confirmMs: 30000,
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

/**
 * Instagram 先点首页「新帖子」。
 *
 * 2026-11 的界面已经不再弹「Post / Reel」二选一：点开就是「创建新帖子」，
 * 直接给一个接收图片/视频的 file input，视频会被当作 Reel 处理。所以先看
 * 对话框里有没有 file input；只有在还是旧版二选一界面时才去点 Reel。
 */
export async function prepare({ page, firstVisible, sleep, log }) {
  const create = await firstVisible(page, config.selectors.createEntry, 15000);
  if (!create) throw new Error('Instagram create entry not found');
  await create.click({ timeout: 8000 });
  await sleep(2500);

  const dialogInput = page.locator('div[role="dialog"] input[type="file"]').first();
  if ((await dialogInput.count().catch(() => 0)) > 0) {
    log('info', 'Instagram composer opened with file input (new UI)');
    return;
  }

  const reel = await firstVisible(page, config.selectors.reelOption, 8000);
  if (!reel) throw new Error('Instagram Reel option not found');
  await reel.click({ timeout: 8000 });
  log('info', 'Instagram Reel option selected');
  await sleep(2500);
}

/** Instagram 点击分享后通常没有二次确认。 */
export async function confirmPublish() {}
