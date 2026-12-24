// YouTube（studio.youtube.com）上传参数（best-effort）。
//
// YouTube 的上传向导和另外三个平台不同：上传后依次是「详细信息 → 视频元素 →
// 检查 → 可见性」四步，最后点「发布」(#done-button)。通用的「填一个文案框就找
// 发布按钮」流程不够用，所以这里用 afterCaption 钩子接管：标题走通用 caption
// 选择器（填文案第一行，<=100 字符），描述、受众、后续步骤和可见性都在钩子里做。

const DESCRIPTION_SELECTORS = [
  'ytcp-social-suggestions-textbox#description-textarea #textbox',
  '#description-textarea #textbox',
  '#description-textarea div[contenteditable="true"]',
];

const NEXT_SELECTORS = ['#next-button', 'ytcp-button#next-button'];

const VISIBILITY_SELECTORS = {
  public: ['tp-yt-paper-radio-button[name="PUBLIC"]', '#privacy-radios tp-yt-paper-radio-button[name="PUBLIC"]'],
  unlisted: ['tp-yt-paper-radio-button[name="UNLISTED"]'],
  private: ['tp-yt-paper-radio-button[name="PRIVATE"]'],
};

export const config = {
  id: 'youtube',
  label: 'YouTube',
  uploadUrl: 'https://studio.youtube.com',
  captionMax: 5000,
  videoExtensions: ['.mp4', '.mov', '.m4v', '.webm'],
  // afterCaption 自己点「下一步」，通用推进逻辑用不到。
  maxAdvanceSteps: 0,
  timings: {
    afterNavMs: 5000,
    uploadWaitMs: 12000,
    captionWaitMs: 25000,
    // 大视频上传完成前 #done-button 一直是禁用的，等久一点。
    publishReadyMs: 120000,
    // 发布后 Studio 有时要等转码/弹窗，给足确认时间。
    confirmMs: 90000,
  },
  // 未登录时 studio.youtube.com 会跳到 accounts.google.com。
  loginHosts: ['accounts.google.com'],
  loginPathPatterns: [
    /^\/(?:ServiceLogin|signin|v3\/signin|accountchooser)(?:[/?#]|$)/i,
  ],
  loginTextPatterns: [
    /sign in to youtube/i,
    /登录 youtube/i,
    /choose an account/i,
  ],
  selectors: {
    fileInput: [
      'input[type="file"][accept*="video"]',
      'input[type="file"]',
    ],
    uploadTrigger: [
      'button:has-text("选择文件")',
      'button:has-text("Select files")',
      '#select-files-button',
    ],
    // 标题框（文案第一行）。
    caption: [
      '#title-textarea #textbox',
      'ytcp-social-suggestions-textbox#title-textarea #textbox',
      'div#textbox[contenteditable="true"]',
    ],
    advance: [],
    publish: ['#done-button', 'ytcp-button#done-button'],
    publishConfirm: [],
    coverInput: [],
    checkpoint: [],
  },
  successUrlPatterns: [
    // /watch 必须带 v=，由 params.isPostUrl 单独判断；这里只放路径型页面。
    /^\/shorts\/[^/]+/,
  ],
  successTextPatterns: [
    /video published/i,
    /视频已发布/,
    /uploads complete/i,
  ],
};

/** 标题只取文案第一行、最多 100 字符；完整文案写进描述。 */
export function captionFor(caption) {
  const firstLine = String(caption || '').split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  return firstLine.slice(0, 100);
}

async function clearAndType(page, locator, text, sleep, log) {
  try {
    await locator.click({ timeout: 8000 });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.press('Backspace');
    await sleep(200);
    if (text) {
      await page.keyboard.insertText(text);
      await sleep(600);
    }
    return true;
  } catch (error) {
    log('warn', `youtube editor input failed: ${error?.message ?? error}`);
    return false;
  }
}

/**
 * 上传页打开后先点「创建 → 上传视频」进入上传向导。
 * 找不到入口时抛普通 Error，由 skill 转成 post_failed（此时还没提交）。
 */
export async function prepare({ page, firstVisible, sleep, log }) {
  let upload = await firstVisible(page, [
    'button:has-text("上传视频")',
    'button:has-text("Upload videos")',
  ], 4000);
  if (!upload) {
    const create = await firstVisible(page, [
      'button:has-text("创建")',
      'button[aria-label="创建"]',
      'button[aria-label="Create"]',
      '#create-icon',
    ], 15000);
    if (!create) throw new Error('YouTube create button not found');
    await create.click({ timeout: 8000 });
    await sleep(1500);
    upload = await firstVisible(page, [
      'tp-yt-paper-item:has-text("上传视频")',
      'ytcp-ve:has-text("上传视频")',
      'text=上传视频',
      'text=Upload videos',
    ], 8000);
    if (!upload) throw new Error('YouTube upload menu item not found');
  }
  await upload.click({ timeout: 8000 });
  log('info', 'YouTube upload wizard opened');
  await sleep(2000);
}

/**
 * 标题填完后：写描述 → 声明非儿童内容 → 连点三次「下一步」到可见性 → 选可见性。
 * 调用时还没点发布，任何失败都还是可重试的 post_failed。
 */
export async function afterCaption({ page, caption, visibility = 'public', firstVisible, sleep, log }) {
  if (caption) {
    const description = await firstVisible(page, DESCRIPTION_SELECTORS, 10000);
    if (description) {
      const ok = await clearAndType(page, description, caption, sleep, log);
      if (!ok) log('warn', 'YouTube description was not filled');
    } else {
      log('warn', 'YouTube description box not found');
    }
  }

  const notKids = await firstVisible(page, [
    'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]',
    '#audience .not-made-for-kids',
  ], 8000);
  if (notKids) await notKids.click({ timeout: 5000 }).catch(() => {});

  for (let step = 0; step < 4; step += 1) {
    const next = await firstVisible(page, NEXT_SELECTORS, 2500);
    if (!next) break;
    const disabled = await next.isDisabled().catch(() => false);
    const ariaDisabled = await next.getAttribute('aria-disabled').catch(() => null);
    if (disabled || ariaDisabled === 'true') {
      await sleep(2000);
      continue;
    }
    await next.click({ timeout: 8000 }).catch(() => {});
    log('info', `YouTube wizard step ${step + 1}`);
    await sleep(2000);
  }

  const radio = await firstVisible(page, VISIBILITY_SELECTORS[visibility], 15000);
  if (!radio) {
    throw new Error(`YouTube visibility option not found (${visibility})`);
  }
  await radio.click({ timeout: 8000 }).catch(() => {});
  await sleep(1200);
  log('info', `YouTube visibility selected: ${visibility}`);
}


/**
 * 发布确认兜底：YouTube Studio 的「视频已发布」弹窗在 shadow DOM 里，
 * 通用扫描拿不到链接/文案。这里直接打开内容列表，按标题（文案首行）找新视频，
 * 找到就返回 youtu.be 链接。
 */
export async function verifyPublished({ page, caption = '', sleep, log }) {
  const snippet = String(caption).split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 40);
  if (!snippet) return null;
  await page.goto('https://studio.youtube.com/channel/UC/videos/upload', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  }).catch(() => {});
  await sleep(9000);
  const found = await page.evaluate((needle) => {
    const rows = [...document.querySelectorAll('ytcp-video-row')];
    for (const row of rows) {
      if (!(row.innerText || '').includes(needle)) continue;
      const anchor = row.querySelector('a[href*="/video/"]');
      const href = anchor?.getAttribute('href') || '';
      const match = href.match(/\/video\/([\w-]{6,})/);
      return { id: match ? match[1] : null, title: (row.innerText || '').split('\n')[0].slice(0, 80) };
    }
    return null;
  }, snippet).catch(() => null);
  if (!found) {
    log('warn', 'YouTube studio verification: uploaded video not found by title');
    return null;
  }
  log('info', `YouTube studio verification: found "${found.title}"`);
  return {
    postUrl: found.id ? `https://youtu.be/${found.id}` : null,
    successSignal: 'studio',
    verifiedBy: 'studio',
  };
}

/**
 * 大文件（AI 成片 40MB+）上传较慢，必须等到上传进度 100% 再继续，否则向导被
 * 关闭后 Studio 会把视频标记为「上传已中断」。轮询向导里的上传进度文案。
 */
export async function afterAttach({ page, sleep, log, timeoutMs = 900000 }) {
  const end = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < end) {
    const text = await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ')).catch(() => '');
    if (/上传已中断|上传已暂停|Upload interrupted|Upload paused/i.test(text)) {
      throw new Error('YouTube upload interrupted');
    }
    const m = text.match(/上传，已完成\s*(\d+)%/) || text.match(/(?:Upload|Uploading)[^%]{0,30}?(\d+)%/i);
    const pct = m ? Number(m[1]) : null;
    if (pct !== null && String(pct) !== last) {
      log('info', `YouTube upload progress ${pct}%`);
      last = String(pct);
    }
    if (/上传，已完成\s*100%|上传完成|Upload complete/i.test(text)) {
      log('info', 'YouTube upload complete 100%');
      return;
    }
    await sleep(3000);
  }
  throw new Error('YouTube upload did not complete in time');
}

/** 点击发布后 YouTube 通常直接关闭向导，没有二次确认。 */
export async function confirmPublish() {}
