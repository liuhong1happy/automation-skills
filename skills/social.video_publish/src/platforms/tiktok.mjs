// TikTok 上传参数（best-effort）。
//
// 上传页是 TikTok Studio，内部组件改版频繁；选择器集中在 selectors 里。
// 注意：TikTok 的默认可见性通常是「仅自己」；本 skill 不主动改隐私设置，
// 需要公开时必须由运营在账号侧或界面里自行确认。

export const config = {
  id: 'tiktok',
  label: 'TikTok',
  uploadUrl: 'https://www.tiktok.com/tiktokstudio/upload',
  captionMax: 2200,
  videoExtensions: ['.mp4', '.mov', '.m4v', '.webm'],
  maxAdvanceSteps: 2,
  timings: {
    afterNavMs: 5000,
    uploadWaitMs: 25000,
    captionWaitMs: 25000,
    publishReadyMs: 15000,
    confirmMs: 30000,
  },
  loginPathPatterns: [
    /^\/(?:login|signup)(?:[/?#]|$)/i,
  ],
  loginTextPatterns: [
    /log in to tiktok/i,
    /登录 tiktok/i,
  ],
  selectors: {
    fileInput: [
      'input[type="file"][accept*="video"]',
      'div[role="dialog"] input[type="file"]',
      'input[type="file"]',
    ],
    uploadTrigger: [
      'button:has-text("选择视频")',
      'button:has-text("Select video")',
      'button:has-text("上传视频")',
    ],
    caption: [
      '.public-DraftEditor-content',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
    ],
    advance: [],
    publish: [
      'button[data-e2e="post_video_button"]',
      'button:has-text("Post")',
      'button:has-text("发布")',
    ],
    publishConfirm: [
      'button:has-text("立即发布")',
      'button:has-text("Publish now")',
    ],
    // TikTok Studio 的「编辑封面」可能提供图片文件输入；找不到就跳过。
    coverInput: [
      'div[role="dialog"] input[type="file"][accept*="image"]',
      'input[type="file"][accept*="image"]',
    ],
    checkpoint: [
      'form[action*="checkpoint"]',
      '#captcha-container',
      '[data-e2e="captcha"]',
    ],
  },
  successUrlPatterns: [
    // 只认作品页；/tiktokstudio/content 只是工作室列表页，不能作为发布成功证据。
    /^\/@[^/]+\/video\/\d+/,
  ],
  successTextPatterns: [
    /your video is being uploaded/i,
    /video (?:has been |was )?posted/i,
    /发布成功/,
    /已发布/,
  ],
};

/** TikTok 不需要额外的前置点击。 */
export async function prepare() {}

/**
 * TikTok 点击 Post 后可能弹「继续发布/立即发布」二次确认。
 * 只点明确的确认按钮，找不到就继续等待结果。
 */
export async function confirmPublish({ page, firstVisible, sleep, log }) {
  await sleep(2500);
  const confirm = await firstVisible(page, config.selectors.publishConfirm, 6000);
  if (confirm) {
    await confirm.click({ timeout: 5000 });
    log('info', 'TikTok publish confirmation clicked');
    await sleep(3000);
  }
}
