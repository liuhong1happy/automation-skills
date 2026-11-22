// 图片头解析：在交给 ffmpeg 完整解码之前，先从文件头读出宽高并做上限检查。
//
// 支持 jpg/jpeg、png、gif、bmp、webp、tif/tiff（参数白名单里的全部格式）。
// 不引入第三方库：市场 skill 安装目录解析不到 sidecar 的 node_modules。
// 解析失败返回 null，由调用方显式失败（fail closed），绝不把未知文件直接交给
// 解码器。

function jpegDimensions(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = buffer[offset + 1];
    while (marker === 0xff) {
      offset += 1;
      marker = buffer[offset + 1];
    }
    // 无长度的独立标记。
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    // EOI / SOS 之前还没遇到 SOF，说明头部不含尺寸。
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 3 >= buffer.length) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 8 >= buffer.length) return null;
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + length;
  }
  return null;
}

function pngDimensions(buffer) {
  if (buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function gifDimensions(buffer) {
  if (buffer.length < 10) return null;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

function bmpDimensions(buffer) {
  if (buffer.length < 26) return null;
  return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) };
}

function webpDimensions(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    const width = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
    const height = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    if (buffer.length < 30) return null;
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === 'VP8L') {
    if (buffer.length < 25) return null;
    const bits = buffer.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  return null;
}

function tiffDimensions(buffer) {
  if (buffer.length < 8) return null;
  const little = buffer[0] === 0x49 && buffer[1] === 0x49;
  const big = buffer[0] === 0x4d && buffer[1] === 0x4d;
  if (!little && !big) return null;
  const read16 = little ? (at) => buffer.readUInt16LE(at) : (at) => buffer.readUInt16BE(at);
  const read32 = little ? (at) => buffer.readUInt32LE(at) : (at) => buffer.readUInt32BE(at);
  if (read16(2) !== 42) return null;
  const ifd = read32(4);
  if (ifd + 2 > buffer.length) return null;
  const count = read16(ifd);
  let width = null;
  let height = null;
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > buffer.length) break;
    const tag = read16(entry);
    const type = read16(entry + 2);
    let value = null;
    if (type === 3) value = read16(entry + 8);
    else if (type === 4) value = read32(entry + 8);
    if (tag === 256) width = value;
    if (tag === 257) height = value;
  }
  return width !== null && height !== null ? { width, height } : null;
}

/**
 * 从图片字节里读出 {format,width,height}；无法识别返回 null。
 */
export function readImageDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    const size = jpegDimensions(buffer);
    return size ? { format: 'jpeg', ...size } : null;
  }
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const size = pngDimensions(buffer);
    return size ? { format: 'png', ...size } : null;
  }
  const head = buffer.toString('ascii', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') {
    const size = gifDimensions(buffer);
    return size ? { format: 'gif', ...size } : null;
  }
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    const size = bmpDimensions(buffer);
    return size ? { format: 'bmp', ...size } : null;
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const size = webpDimensions(buffer);
    return size ? { format: 'webp', ...size } : null;
  }
  if ((buffer[0] === 0x49 && buffer[1] === 0x49) || (buffer[0] === 0x4d && buffer[1] === 0x4d)) {
    const size = tiffDimensions(buffer);
    return size ? { format: 'tiff', ...size } : null;
  }
  return null;
}

/**
 * 校验尺寸上限。返回 {ok:true,width,height} 或 {ok:false,reason}。
 */
export function validateImageDimensions(dimensions, { maxDimension, maxPixels }) {
  if (!dimensions) return { ok: false, reason: 'unrecognized image header' };
  const { width, height } = dimensions;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: `invalid image dimensions ${width}x${height}` };
  }
  if (width > maxDimension || height > maxDimension) {
    return {
      ok: false,
      reason: `image dimensions ${width}x${height} exceed ${maxDimension}px limit`,
    };
  }
  if (width * height > maxPixels) {
    return {
      ok: false,
      reason: `image has ${width * height} pixels, above the ${maxPixels} pixel limit`,
    };
  }
  return { ok: true, width, height };
}
