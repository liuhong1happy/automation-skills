// 图片站点水印 + 正文链接清理。
//
// 背景：Facebook 对每个主页每月只有 8 条「文字里的链接」额度，用完后面上
// 「订阅 Meta One」弹窗并阻止发布。把站点域名做进图片水印不会被算作链接，
// 所以发帖前按目标主页给图片加域名水印，并把正文里指向自家站点的 URL 去掉
// （保留域名在图片上），避免触发链接额度导致整条帖子发不出去。
//
// 水印不带 VIN；域名映射：
//   Sinoautocars 主页 / 个人主页带 sinoautocars 链接 → www.sinoautocars.com
//   China Used Car 主页 / china-usedcar 链接       → www.china-usedcar.com
//   Cccarchina 主页 / cccarchina 链接              → www.cccarchina.com

import fs from 'node:fs/promises';
import path from 'node:path';

// target.name / pageId 归一化后（小写、去空格和连字符）对应的水印域名。
const TARGET_DOMAINS = Object.freeze({
  sinoautocars: 'www.sinoautocars.com',
  '61596043388599': 'www.sinoautocars.com',
  chinausedcar: 'www.china-usedcar.com',
  '61596184412582': 'www.china-usedcar.com',
  cccarchina: 'www.cccarchina.com',
});

const SITE_HOSTS = Object.freeze([
  { pattern: 'sinoautocars\\.com', domain: 'www.sinoautocars.com' },
  { pattern: 'china-usedcar\\.com', domain: 'www.china-usedcar.com' },
  { pattern: 'cccarchina\\.com', domain: 'www.cccarchina.com' },
]);

export const MAX_IMAGE_EDGE = 1920;

function normalizeTargetKey(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

/** 从目标主页/个人主页信息或正文里的站点链接推断水印域名；推不出返回 null。 */
export function resolveWatermarkDomain(target, text = '') {
  const candidates = [];
  if (target?.pageId) candidates.push(target.pageId);
  if (typeof target?.target === 'string') {
    candidates.push(target.target.replace(/^page:/i, ''));
  }
  if (Array.isArray(target?.aliases)) candidates.push(...target.aliases);
  if (target?.name) candidates.push(target.name);
  for (const candidate of candidates) {
    const key = normalizeTargetKey(candidate);
    if (key && TARGET_DOMAINS[key]) return TARGET_DOMAINS[key];
  }
  const raw = String(text ?? '');
  for (const { pattern, domain } of SITE_HOSTS) {
    if (new RegExp(pattern, 'i').test(raw)) return domain;
  }
  return null;
}

/** 去掉正文里指向自家站点的 URL；如果整行只剩「Full listing...:」之类的标签则整行删掉。 */
export function stripSiteLinksFromText(text) {
  const raw = String(text ?? '');
  if (!raw) return raw;
  const urlRe = new RegExp(
    `(?:https?:\\/\\/)?(?:www\\.)?(?:${SITE_HOSTS.map((h) => h.pattern).join('|')})(?:\\/[^\\s]*)?`,
    'gi',
  );
  const labelOnly = /^(?:full listing(?: with photos)?|annonce compl[eè]te(?: avec photos)?|an[uú]ncio completo(?: com fotos)?|anuncio completo(?: con fotos)?)[\s:：.-]*$/i;
  const kept = [];
  for (const line of raw.split(/\r?\n/)) {
    urlRe.lastIndex = 0;
    if (!urlRe.test(line)) {
      kept.push(line);
      continue;
    }
    urlRe.lastIndex = 0;
    const cleaned = line
      .replace(urlRe, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\s*[:：]\s*$/, '')
      .trim();
    if (!cleaned || labelOnly.test(cleaned)) continue;
    kept.push(cleaned);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 生成右下角半透明黑底白字的域名水印 SVG（尺寸与目标图一致）。 */
export function buildWatermarkSvg(width, height, domain) {
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  const fontSize = Math.max(20, Math.round(w * 0.0265));
  const pad = Math.max(12, Math.round(fontSize * 0.5));
  const padX = Math.round(fontSize * 0.45);
  const padY = Math.round(fontSize * 0.22);
  const textWidth = Math.ceil(String(domain).length * fontSize * 0.62);
  const boxW = textWidth + padX * 2;
  const boxH = fontSize + padY * 2;
  const boxX = Math.max(0, w - pad - boxW);
  const boxY = Math.max(0, h - pad - boxH);
  const textX = boxX + boxW - padX;
  const textY = boxY + padY + Math.round(fontSize * 0.82);
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + `<rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" fill="#000000" fill-opacity="0.6"/>`
    + `<text x="${textX}" y="${textY}" text-anchor="end" font-family="Arial, Helvetica, sans-serif" `
    + `font-weight="bold" font-size="${fontSize}" fill="#ffffff">${escapeXml(domain)}</text>`
    + '</svg>';
}

/**
 * 给已下载到 artifactDir 的图片副本加域名水印，返回新路径（顺序与输入一致）。
 * 输出 ≤1920 长边、JPEG q85，写到 <artifactDir>/watermarked/<domain>/。
 */
export async function watermarkImages({ imagePaths, artifactDir, domain, sharp }) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) return [];
  if (typeof sharp !== 'function') throw new Error('sharp is unavailable');
  if (!artifactDir) throw new Error('artifactDir is required to watermark images');
  const safeDomain = String(domain).replace(/[^a-z0-9.-]/gi, '_');
  const outDir = path.join(artifactDir, 'watermarked', safeDomain);
  await fs.mkdir(outDir, { recursive: true });

  const outputs = [];
  for (let index = 0; index < imagePaths.length; index += 1) {
    const source = imagePaths[index];
    const resized = await sharp(source)
      .rotate()
      .resize({
        width: MAX_IMAGE_EDGE,
        height: MAX_IMAGE_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 88 })
      .toBuffer();
    const meta = await sharp(resized).metadata();
    const width = meta.width || MAX_IMAGE_EDGE;
    const height = meta.height || MAX_IMAGE_EDGE;
    const svg = Buffer.from(buildWatermarkSvg(width, height, domain), 'utf8');
    const base = path.basename(source, path.extname(source)).replace(/[^a-zA-Z0-9_-]/g, '_') || String(index + 1);
    const outPath = path.join(outDir, `${base}.jpg`);
    await sharp(resized)
      .composite([{ input: svg, top: 0, left: 0 }])
      .jpeg({ quality: 85 })
      .toFile(outPath);
    outputs.push(outPath);
  }
  return outputs;
}
