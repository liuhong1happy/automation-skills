// skill: china-usedcar.collect@1.2.1
//
// 用真实 Chrome 打开 china-usedcar.com 车辆详情页（/<lang>/vehicle/<VIN>），
// 抽取 VIN、标题、价格与规格，并把图片逐张下载到本机素材目录。
// 站点差异全部收在 src/site.mjs；新增独立站时复制整个 skill 包并改站点配置与
// 提取逻辑，sidecar / 服务端都无需改动。
//
// 错误码：url_not_allowed / page_load_timeout / artifact_write_failed /
//         browser_launch_failed。抽不到的字段给 null / []，不整条失败；
//         单张图片失败只计入 skipped。

import fs from 'node:fs/promises';
import path from 'node:path';

import { extractVehiclePage } from './extract.mjs';
import { site } from './site.mjs';

export const id = 'china-usedcar.collect';
export const version = '1.2.1';

const MAX_IMAGES_MIN = 1;
const MAX_IMAGES_MAX = 30;
const MAX_IMAGES_DEFAULT = 12;
const MAX_TOTAL_MB_MIN = 1;
const MAX_TOTAL_MB_MAX = 200;
const MAX_TOTAL_MB_DEFAULT = 60;
const TIMEOUT_MIN = 5000;
const TIMEOUT_MAX = 120000;
const TIMEOUT_DEFAULT = 60000;
const THUMBNAIL_SIZE = 96;
const THUMBNAIL_MAX = 10;

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function parseIntOr(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return fallback;
}

function normalizeParams(raw, targetSite) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    maxImages: clamp(parseIntOr(input.maxImages, MAX_IMAGES_DEFAULT), MAX_IMAGES_MIN, MAX_IMAGES_MAX),
    maxTotalMB: clamp(parseIntOr(input.maxTotalMB, MAX_TOTAL_MB_DEFAULT), MAX_TOTAL_MB_MIN, MAX_TOTAL_MB_MAX),
    timeoutMs: clamp(parseIntOr(input.timeoutMs, TIMEOUT_DEFAULT), TIMEOUT_MIN, TIMEOUT_MAX),
    headless: typeof input.headless === 'boolean' ? input.headless : targetSite.headlessDefault,
  };
}

/**
 * 校验车辆详情页 URL：只允许本站域名与 /<lang>/vehicle/<VIN> 路径。
 * @returns {{url: URL, vin: string}}
 */
export function parseUrl(raw, targetSite = site, SkillErrorClass = Error) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new SkillErrorClass('url_not_allowed', 'url is required');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new SkillErrorClass('url_not_allowed', `not a valid absolute URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SkillErrorClass('url_not_allowed', `unsupported protocol: ${url.protocol}`);
  }
  if (!targetSite.hosts.includes(url.hostname.toLowerCase())) {
    throw new SkillErrorClass(
      'url_not_allowed',
      `host not allowed for ${targetSite.id}: ${url.hostname}（允许：${targetSite.hosts.join(', ')}）`,
    );
  }
  const match = targetSite.vehiclePath.exec(url.pathname);
  if (!match) {
    throw new SkillErrorClass(
      'url_not_allowed',
      `not a vehicle detail page: ${url.pathname}（应形如 /<lang>/vehicle/<VIN>）`,
    );
  }
  return { url, vin: match[2] };
}

function requireArtifactDir(raw, SkillErrorClass) {
  if (typeof raw !== 'string' || raw.trim() === '' || !raw.startsWith('/')) {
    throw new SkillErrorClass('artifact_write_failed', 'artifactDir must be an absolute path');
  }
  return raw;
}

function remainingMs(deadline, SkillErrorClass) {
  const left = deadline - Date.now();
  if (left <= 0) throw new SkillErrorClass('page_load_timeout', 'run timed out');
  return left;
}

async function buildThumbnails(sdk, images, artifactDir, ctx) {
  const out = [];
  for (const image of images.slice(0, THUMBNAIL_MAX)) {
    try {
      const buffer = await sdk.sharp(path.join(artifactDir, image.name))
        .rotate()
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'cover' })
        .jpeg({ quality: 72 })
        .toBuffer();
      out.push({ name: image.name, dataUri: `data:image/jpeg;base64,${buffer.toString('base64')}` });
    } catch (error) {
      // 保留占位，缩略图下标必须与 images 对齐（服务端用下标裁剪图片）。
      out.push({ name: image.name, dataUri: '' });
      ctx.log?.('info', `thumbnail failed for ${image.name}: ${error?.message ?? error}`);
    }
  }
  return out;
}

export async function execute({ params, ctx }) {
  const sdk = ctx.sdk;
  const { signal } = ctx;
  const SkillError = sdk.SkillError;

  let parsed;
  try {
    parsed = parseUrl(params?.url, site, SkillError);
  } catch (error) {
    throw error;
  }
  const { url, vin } = parsed;
  const { maxImages, maxTotalMB, headless, timeoutMs } = normalizeParams(params, site);
  const artifactDir = requireArtifactDir(params?.artifactDir, SkillError);
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();

  try {
    await fs.mkdir(artifactDir, { recursive: true });
  } catch (error) {
    throw new SkillError('artifact_write_failed', `failed to create ${artifactDir}: ${error?.message ?? error}`);
  }

  let chrome = null;
  const profileDir = sdk.ensureProfileDir(`${site.id}-collect`);

  try {
    ctx.log?.('info', `launching chrome (skill=${id}, site=${site.id}, headless=${headless}, profile=${profileDir})`);
    ctx.progress?.(5, 'launching browser');
    chrome = await sdk.abortable(sdk.launchChrome({ profileDir, headless }), signal);
    ctx.log?.('info', 'browser ready');
    ctx.progress?.(15, 'browser ready');

    const page = chrome.page;
    ctx.log?.('info', `navigating to ${url.href}`);
    try {
      const response = await sdk.abortable(
        page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: remainingMs(deadline, SkillError) }),
        signal,
      );
      ctx.log?.('info', `loaded status=${response ? response.status() : 'unknown'}`);
    } catch (error) {
      if (error instanceof sdk.AbortError || error?.name === 'AbortError') throw error;
      throw new SkillError('page_load_timeout', `navigation failed: ${error?.message ?? error}`);
    }

    ctx.progress?.(60, 'page loaded');

    // 新版导购站为客户端渲染：等首屏标题节点出现并稍等数据落盘再抽取。
    if (site.waitForSelector) {
      try {
        await sdk.abortable(
          page.waitForSelector(site.waitForSelector, {
            state: 'visible',
            timeout: Math.min(remainingMs(deadline, SkillError), 15000),
          }),
          signal,
        );
        await sdk.abortable(sdk.sleep(1200), signal);
      } catch (error) {
        if (error instanceof sdk.AbortError || error?.name === 'AbortError') throw error;
        // 等不到也继续抽一次，由抽取结果决定字段为空。
      }
    }

    let extracted;
    try {
      extracted = await sdk.abortable(page.evaluate(extractVehiclePage, site.selectors), signal);
    } catch (error) {
      if (error instanceof sdk.AbortError || error?.name === 'AbortError') throw error;
      throw new SkillError('page_load_timeout', `failed to extract page data: ${error?.message ?? error}`);
    }

    const candidates = (extracted.imageUrls ?? []).slice(0, maxImages);
    ctx.log?.(
      'info',
      `extracted title=${JSON.stringify(extracted.title)} specs=${extracted.specs.length} images=${candidates.length} `
        + `videos=${Array.isArray(extracted.videoUrls) ? extracted.videoUrls.length : 0}`,
    );
    ctx.progress?.(70, 'downloading images');

    const total = candidates.length;
    const { images, skipped, totalBytes } = await sdk.downloadImages({
      urls: candidates,
      artifactDir,
      maxTotalBytes: maxTotalMB * 1024 * 1024,
      allowedImageHosts: new Set(site.imageHosts),
      signal,
      onDownloaded: (entry) => {
        ctx.log?.('info', `saved ${entry.name} (${entry.bytes} bytes) <- ${entry.sourceUrl}`);
        const pct = total > 0 ? 70 + Math.round(((entry.index + 1) / total) * 30) : 100;
        ctx.progress?.(Math.min(pct, 100), `downloaded ${entry.name}`);
      },
      onSkipped: (reason, sourceUrl) => {
        ctx.log?.('info', `skipped image (${reason}): ${sourceUrl}`);
      },
    });

    ctx.progress?.(100, 'done');
    ctx.log?.('info', `collected ${images.length} images, skipped ${skipped}`);

    const thumbnails = await buildThumbnails(sdk, images, artifactDir, ctx);

    return {
      site: site.id,
      vin,
      pageTitle: extracted.pageTitle ?? null,
      title: extracted.title ?? null,
      price: extracted.price ?? null,
      specs: extracted.specs ?? [],
      artifactDir,
      images,
      thumbnails,
      imageCount: images.length,
      videoUrls: Array.isArray(extracted.videoUrls) ? extracted.videoUrls : [],
      videoUrl: (Array.isArray(extracted.videoUrls) && extracted.videoUrls.length > 0) ? extracted.videoUrls[0] : null,
      skipped,
      totalBytes,
      tookMs: Date.now() - started,
    };
  } finally {
    if (chrome) {
      try {
        await chrome.close();
      } catch {
        // close 失败不影响结果。
      }
    }
  }
}
