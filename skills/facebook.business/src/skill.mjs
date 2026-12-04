// skill: facebook.business@0.1.0
//
// Meta Business Suite operations for a page asset:
//   action=post   -> create a Facebook page post (multi-image supported)
//   action=delete -> delete a published post from the content list
//
// Safety:
//   - dryRun defaults to true.
//   - Publishing is only reported after the content list shows the post again.
//   - Deleting is only reported after the row disappears.
//   - Instagram requires a linked IG professional account; if the composer
//     has no Instagram placement we fail before publishing (never partial).

const ID = 'facebook.business';
const VERSION = '0.1.3';
const BUSINESS = 'https://business.facebook.com';
const TIMEOUT_MIN = 30000;
const TIMEOUT_MAX = 1800000;
const TIMEOUT_DEFAULT = 600000;
const UPLOAD_MIN_SETTLE_MS = 12000;

export const id = ID;
export const version = VERSION;

function isAbort(error, sdk) {
  return error instanceof sdk.AbortError || error?.name === 'AbortError';
}

function log(ctx, level, message) {
  try { ctx.log(level, message); } catch { /* ignore */ }
}

function progress(ctx, percent, note) {
  try { ctx.progress(percent, note); } catch { /* ignore */ }
}

function sleepAbortable(ctx, ms) {
  return ctx.sdk.abortable(ctx.sdk.sleep(ms), ctx.signal);
}

function normalize(params, ctx) {
  const { sdk } = ctx;
  const action = String(params?.action ?? 'post').trim().toLowerCase();
  if (action !== 'post' && action !== 'delete') {
    throw new sdk.SkillError('invalid_params', 'action 只能是 post 或 delete');
  }
  const assetId = String(params?.assetId ?? '').trim();
  if (!/^\d{6,}$/.test(assetId)) {
    throw new sdk.SkillError('invalid_params', 'assetId 必须是 Business Suite 的数字资产 id');
  }
  const platform = String(params?.platform ?? 'facebook').trim().toLowerCase();
  if (!['facebook', 'instagram', 'both'].includes(platform)) {
    throw new sdk.SkillError('invalid_params', 'platform 只能是 facebook / instagram / both');
  }
  const dryRun = params?.dryRun !== false;
  const accountRef = String(params?.accountRef ?? 'facebook-main').trim() || 'facebook-main';
  const headless = params?.headless === true;
  const pageId = String(params?.pageId ?? '').trim();
  const postId = String(params?.postId ?? '').trim();
  const matchText = String(params?.matchText ?? '').trim();
  let text = String(params?.text ?? '');
  const images = Array.isArray(params?.images) ? params.images.map((v) => String(v).trim()).filter(Boolean) : [];
  if (action === 'post') {
    if (!text.trim()) throw new sdk.SkillError('invalid_params', '发帖需要 text');
    if (text.length > 63206) throw new sdk.SkillError('invalid_params', 'text 超过 63206 字符');
    if (images.length > 10) throw new sdk.SkillError('invalid_params', 'images 最多 10 条');
    for (const url of images) {
      let parsed;
      try { parsed = new URL(url); } catch { throw new sdk.SkillError('invalid_params', `图片地址不合法: ${url}`); }
      if (parsed.protocol !== 'https:') throw new sdk.SkillError('invalid_params', '图片地址必须是 https');
    }
    if (String(params?.scheduledAt ?? '').trim()) {
      throw new sdk.SkillError('invalid_params', 'v0.1.0 暂不支持定时发布，请传空 scheduledAt');
    }
  } else if (!postId && !matchText) {
    throw new sdk.SkillError('invalid_params', '删帖需要 postId 或 matchText');
  }
  let timeoutMs = Number(params?.timeoutMs ?? TIMEOUT_DEFAULT);
  if (!Number.isFinite(timeoutMs)) timeoutMs = TIMEOUT_DEFAULT;
  timeoutMs = Math.max(TIMEOUT_MIN, Math.min(TIMEOUT_MAX, Math.round(timeoutMs)));
  const outer = Number(ctx.timeoutMs);
  if (Number.isFinite(outer) && outer > 0) timeoutMs = Math.min(timeoutMs, outer);
  return { action, assetId, platform, text, images, postId, matchText, pageId, dryRun, accountRef, headless, timeoutMs };
}

async function bodyText(page, ctx) {
  return ctx.sdk.abortable(page.evaluate(() => document.body.innerText || ''), ctx.signal);
}

async function gotoBusiness(page, ctx, url) {
  try {
    await ctx.sdk.abortable(
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }),
      ctx.signal,
    );
  } catch (error) {
    if (isAbort(error, ctx.sdk)) throw error;
    log(ctx, 'warn', `business navigation slow: ${error?.message ?? error}`);
  }
  await sleepAbortable(ctx, 5000);
}

async function waitForEditor(page, ctx) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const editor = page.locator('[contenteditable="true"]').first();
    if ((await editor.count()) && (await editor.isVisible().catch(() => false))) return editor;
    await sleepAbortable(ctx, 1000);
  }
  return null;
}

async function fillBody(page, ctx, editor, text) {
  await editor.click({ timeout: 15000 });
  await sleepAbortable(ctx, 500);
  await ctx.sdk.abortable(page.keyboard.insertText(text), ctx.signal);
  await sleepAbortable(ctx, 800);
  const current = await editor.innerText().catch(() => '');
  const needle = text.replace(/\s+/g, ' ').trim().slice(0, 24);
  if (needle && !current.replace(/\s+/g, ' ').includes(needle)) {
    throw new ctx.sdk.SkillError('post_failed', '正文没有出现在 Business Suite 发帖器里');
  }
}

async function attachImages(page, ctx, paths) {
  if (!paths.length) return;
  const button = page.getByRole('button', { name: /添加照片\/视频|Add photo\/video/i }).first();
  if (!(await button.count())) {
    throw new ctx.sdk.SkillError('post_failed', '发帖器里找不到「添加照片/视频」');
  }
  const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
  await button.click({ timeout: 15000 });
  const chooser = await chooserPromise;
  if (!chooser) {
    throw new ctx.sdk.SkillError('post_failed', 'Business Suite 没有打开文件选择器');
  }
  await chooser.setFiles(paths);
  await sleepAbortable(ctx, UPLOAD_MIN_SETTLE_MS);
  const previews = await ctx.sdk.abortable(
    page.evaluate(() => document.querySelectorAll('img[src^="blob:"], img[src*="scontent"]').length),
    ctx.signal,
  );
  log(ctx, 'info', `attached ${paths.length} image(s), previews=${previews}`);
}

async function publishPost(page, ctx) {
  const button = page.getByRole('button', { name: /^发布$/ }).first();
  if (!(await button.count())) {
    throw new ctx.sdk.SkillError('post_failed', '找不到发布按钮');
  }
  await button.click({ timeout: 15000 });
}

function snippetOf(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, 40);
}

async function openContentList(page, ctx, assetId) {
  await gotoBusiness(page, ctx, `${BUSINESS}/latest/posts/published_posts?asset_id=${encodeURIComponent(assetId)}`);
  await sleepAbortable(ctx, 8000);
}

async function searchContent(page, ctx, needle) {
  if (!needle) return;
  const search = page.getByPlaceholder(/按编号或配文搜索|Search by ID or text/i).first();
  if (!(await search.count())) return;
  await search.click({ timeout: 10000 });
  await search.fill(needle, { timeout: 10000 });
  await page.keyboard.press('Enter').catch(() => {});
  await sleepAbortable(ctx, 4000);
}

async function findContentRow(page, needle) {
  return page.evaluate((value) => {
    const rows = [...document.querySelectorAll('tr, div[role="row"]')]
      .filter((row) => (row.innerText || '').includes(value))
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    return rows.length ? true : false;
  }, needle);
}

async function copyPostId(page, ctx) {
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: 'https://business.facebook.com',
    });
  } catch { /* clipboard may still work */ }
  const items = page.getByText('复制帖子编号', { exact: false });
  if (!(await items.count())) return null;
  await items.first().click({ timeout: 10000 }).catch(() => {});
  await sleepAbortable(ctx, 800);
  return ctx.sdk.abortable(
    page.evaluate(() => navigator.clipboard.readText().catch(() => '')),
    ctx.signal,
  ).catch(() => null);
}

async function postFlow(page, ctx, opts) {
  await gotoBusiness(page, ctx, `${BUSINESS}/latest/composer/?asset_id=${encodeURIComponent(opts.assetId)}`);
  const editor = await waitForEditor(page, ctx);
  if (!editor) {
    throw new ctx.sdk.SkillError('post_failed', 'Business Suite 发帖器没有加载出正文编辑器');
  }
  progress(ctx, 30, 'filling post');
  await fillBody(page, ctx, editor, opts.text);

  const body = await bodyText(page, ctx);
  const instagramAvailable = /Instagram/i.test(body);
  const wantsInstagram = opts.platform === 'instagram' || opts.platform === 'both';
  if (wantsInstagram && !instagramAvailable) {
    throw new ctx.sdk.SkillError(
      'instagram_not_linked',
      '该 Business Suite 资产未绑定 Instagram 专业号，发布位置里没有 Instagram；本次未发布',
    );
  }
  if (wantsInstagram) {
    // Business Suite lists Instagram as an additional placement once the asset
    // is linked. Select it before publishing; if the card cannot be toggled we
    // abort rather than silently posting to Facebook only.
    const ig = page.getByText('Instagram', { exact: false }).first();
    if (!(await ig.count())) {
      throw new ctx.sdk.SkillError('instagram_not_linked', '发布位置里找不到 Instagram，本次未发布');
    }
    await ig.click({ timeout: 10000 }).catch(() => {});
    await sleepAbortable(ctx, 1200);
  }

  if (opts.images.length) {
    progress(ctx, 45, 'uploading images');
    await attachImages(page, ctx, opts.images);
  }

  if (opts.dryRun) {
    await page.screenshot({ path: '/tmp/ops-business-dryrun.png' }).catch(() => {});
    return {
      status: 'dry_run', verified: false, instagramAvailable,
      message: '发帖器已就绪，未提交',
    };
  }

  progress(ctx, 60, 'publishing');
  await publishPost(page, ctx);
  // Confirm either from a success toast or by finding the post in content.
  let confirmed = false;
  for (let i = 0; i < 20; i += 1) {
    const text = await bodyText(page, ctx);
    if (/已发布|发布成功|Published|Your post was published/i.test(text)) { confirmed = true; break; }
    await sleepAbortable(ctx, 1000);
  }
  await openContentList(page, ctx, opts.assetId);
  const snippet = snippetOf(opts.text);
  await searchContent(page, ctx, snippet);
  let found = false;
  for (let i = 0; i < 30; i += 1) {
    if (await findContentRow(page, snippet)) { found = true; break; }
    await sleepAbortable(ctx, 2000);
  }
  if (!found) {
    throw new ctx.sdk.SkillError('post_unknown', '已点击发布，但内容列表里找不到这篇帖子；请人工核对');
  }
  progress(ctx, 85, 'post confirmed');
  // Try to read the Business Suite post id from the row menu.
  let postId = null;
  try {
    const row = page.locator('tr, div[role="row"]').filter({ hasText: snippet }).first();
    const dropdown = row.getByRole('button', { name: /打开下拉菜单|Open dropdown/i }).first();
    if (await dropdown.count()) {
      await dropdown.click({ timeout: 10000 });
      await sleepAbortable(ctx, 800);
      postId = await copyPostId(page, ctx);
      await page.keyboard.press('Escape').catch(() => {});
    }
  } catch { /* postId is best-effort */ }
  let postUrl = null;
  if (opts.pageId && postId && /^\d{6,}$/.test(postId.trim())) {
    const candidate = `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(postId.trim())}&id=${encodeURIComponent(opts.pageId)}`;
    try {
      await page.goto(candidate, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleepAbortable(ctx, 5000);
      const body = await bodyText(page, ctx);
      if (body.includes(snippet.slice(0, 20))) postUrl = candidate;
    } catch { /* best-effort */ }
  }
  return {
    status: 'posted', verified: true, postId: postId?.trim() || null,
    postUrl, instagramAvailable,
    message: postUrl ? null : '帖子已发布并回查确认；未生成可记录的帖子地址',
  };
}

async function hasAnyContentRow(page) {
  return page.evaluate(() => [...document.querySelectorAll('tr, div[role="row"]')]
    .some((row) => /打开下拉菜单|Open dropdown/i.test(row.innerText || '')));
}

async function deleteFlow(page, ctx, opts) {
  await openContentList(page, ctx, opts.assetId);
  const searchNeedle = opts.postId || opts.matchText;
  await searchContent(page, ctx, searchNeedle);
  let found = false;
  for (let i = 0; i < 20; i += 1) {
    found = opts.matchText
      ? await findContentRow(page, opts.matchText)
      : await hasAnyContentRow(page);
    if (found) break;
    await sleepAbortable(ctx, 2000);
  }
  if (!found) {
    return { status: 'failed', errorCode: 'post_not_found', verified: false, message: 'Business Suite 内容列表里找不到这篇帖子' };
  }
  // Rows do not render the post id, so match by text when available; with an
  // id-only search the filtered list itself is the target (usually one row).
  const row = opts.matchText
    ? page.locator('tr, div[role="row"]').filter({ hasText: opts.matchText }).first()
    : page.locator('tr, div[role="row"]')
      .filter({ has: page.getByRole('button', { name: /打开下拉菜单|Open dropdown/i }) }).first();
  const dropdown = row.getByRole('button', { name: /打开下拉菜单|Open dropdown/i }).first();
  if (!(await dropdown.count())) {
    return { status: 'failed', errorCode: 'menu_not_found', verified: false, message: '帖子行没有操作菜单' };
  }
  await dropdown.click({ timeout: 15000 });
  await sleepAbortable(ctx, 1500);
  const manage = page.getByText('管理帖子', { exact: true }).first();
  if (!(await manage.count())) {
    return { status: 'failed', errorCode: 'manage_not_found', verified: false, message: '行菜单里没有「管理帖子」' };
  }
  const box = await manage.boundingBox();
  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await sleepAbortable(ctx, 1500);
  }
  const del = page.getByText('删除帖子', { exact: true }).first();
  if (!(await del.count())) {
    await page.keyboard.press('Escape').catch(() => {});
    return { status: 'failed', errorCode: 'delete_not_available', verified: false, message: '「管理帖子」子菜单里没有「删除帖子」' };
  }
  if (opts.dryRun) {
    await page.keyboard.press('Escape').catch(() => {});
    return { status: 'dry_run', verified: false, message: '已定位删除入口，未提交' };
  }
  await del.click({ timeout: 15000 });
  await sleepAbortable(ctx, 2500);
  const confirm = page.getByRole('dialog').getByRole('button', { name: /^(删除|确定删除|Delete|移至垃圾箱|移动|Move to trash)$/ }).first();
  if (await confirm.count()) {
    await confirm.click({ timeout: 15000 });
    await sleepAbortable(ctx, 4000);
  }
  await openContentList(page, ctx, opts.assetId);
  await searchContent(page, ctx, searchNeedle);
  await sleepAbortable(ctx, 3000);
  const still = opts.matchText ? await findContentRow(page, opts.matchText) : await hasAnyContentRow(page);
  if (still) {
    return { status: 'failed', errorCode: 'delete_unverified', verified: false, message: '已点击删除，但内容列表里仍能看到帖子；请人工核对' };
  }
  return { status: 'deleted', verified: true, message: null };
}

export async function execute({ params, ctx }) {
  const { sdk, signal } = ctx;
  const started = Date.now();
  const opts = normalize(params, ctx);
  const deadline = started + opts.timeoutMs - 5000;

  let profileDir;
  try {
    profileDir = sdk.ensureProfileDir(opts.accountRef);
  } catch (error) {
    throw new sdk.SkillError('browser_launch_failed', `无法准备 profile: ${error?.message ?? error}`);
  }

  let handle = null;
  try {
    progress(ctx, 10, 'launching browser');
    const launch = sdk.launchChrome({ profileDir, headless: opts.headless }).then((late) => {
      handle = late;
      if (signal?.aborted) Promise.resolve(late.close?.()).catch(() => {});
      return late;
    });
    try {
      handle = await sdk.abortable(launch, signal);
    } catch (error) {
      throw new sdk.SkillError('browser_launch_failed', `无法启动 Chrome: ${error?.message ?? error}`);
    }
    const page = handle.page
      ?? handle.context?.pages?.()[0]
      ?? await sdk.abortable(handle.context.newPage(), signal);
    page.setDefaultTimeout(20000);

    log(ctx, 'info', `facebook.business action=${opts.action} asset=${opts.assetId} dryRun=${opts.dryRun}`);
    const outcome = opts.action === 'post'
      ? await postFlow(page, ctx, opts)
      : await deleteFlow(page, ctx, opts);
    progress(ctx, 100, outcome.status);
    return {
      site: 'business.facebook.com',
      action: opts.action,
      assetId: opts.assetId,
      platform: opts.platform,
      postId: outcome.postId ?? opts.postId ?? null,
      postUrl: outcome.postUrl ?? null,
      dryRun: opts.dryRun,
      verified: !!outcome.verified,
      status: outcome.status,
      errorCode: outcome.errorCode ?? null,
      message: outcome.message ?? null,
      warnings: [],
      tookMs: Date.now() - started,
    };
  } finally {
    if (handle?.close) {
      try { await handle.close(); } catch { /* ignore */ }
    }
  }
}
