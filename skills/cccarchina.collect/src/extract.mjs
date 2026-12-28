// 车辆详情页的通用字段提取脚本。
//
// 这个函数由 `page.evaluate(extractVehiclePage, site.selectors)` 在页面上下文里执行，
// 因此：
//   - 只能引用参数与浏览器全局对象，不能闭包引用模块里的任何变量；
//   - 任何字段抽不到都返回 null / []，绝不抛错；
//   - selectors 由站点配置传入，站点之间的差异只体现在选择器上。
//
// 已在 2026-11-18 对 china-usedcar.com 与 sinoautocars.com 的真实详情页验证：
//   h1 → 标题；.pinfo-id → VIN；.pinfo-price-main / CAR_PRICE → 价格；
//   .pinfo-cell 与 .specs table tr → 规格；G_IMAGES / gallery img → 图片。

export function extractVehiclePage(selectors) {
  const cfg = selectors && typeof selectors === 'object' ? selectors : {};

  const clean = (value) => {
    if (typeof value !== 'string') return null;
    const text = value.replace(/\s+/g, ' ').trim();
    return text === '' ? null : text;
  };
  const textOf = (el) => clean(el ? el.textContent : null);
  const selectorList = (name) => {
    const value = cfg[name];
    if (Array.isArray(value)) return value;
    return typeof value === 'string' && value !== '' ? [value] : [];
  };
  const firstText = (name) => {
    for (const selector of selectorList(name)) {
      let el;
      try {
        el = document.querySelector(selector);
      } catch {
        continue;
      }
      const text = textOf(el);
      if (text !== null) return text;
    }
    return null;
  };

  const pageTitle = clean(document.title);
  const title = firstText('title');
  let vin = firstText('vin');
  if (vin === null) {
    const matched = (document.body?.innerText || '').match(/\b[A-HJ-NPR-Z0-9]{17}\b/);
    if (matched) vin = matched[0];
  }

  // 价格优先取侧栏主价，其次页面脚本里的 CAR_PRICE（内联脚本的 var 声明，属于全局作用域），
  // 新版导购站再从 JSON-LD Car.offers 取价格。页面对未登录访客会把主价打码成
  // "$3****"（星号），这种值不是真实价格，必须继续回退到 JSON-LD 里的结构化 price。
  const isMaskedPrice = (value) => typeof value === 'string' && value.includes('*');
  let price = firstText('price');
  if (isMaskedPrice(price)) price = null;
  if (price === null) {
    try {
      if (typeof CAR_PRICE !== 'undefined') price = clean(String(CAR_PRICE));
    } catch {
      price = null;
    }
    if (isMaskedPrice(price)) price = null;
  }
  if (price === null) {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          if (!item || item['@type'] !== 'Car') continue;
          const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers;
          if (offer && offer.price !== undefined && offer.price !== null && offer.price !== '') {
            const currency = clean(offer.priceCurrency) || 'USD';
            const num = Number(offer.price);
            price = Number.isFinite(num)
              ? `${currency === 'USD' ? '$' : `${currency} `}${num.toLocaleString('en-US')}`
              : clean(String(offer.price));
            break;
          }
        }
      } catch {
        // 忽略无法解析的 JSON-LD。
      }
      if (price !== null) break;
    }
  }

  // 规格：侧栏摘要 + 配置表全部行；同名 label 只保留第一次出现。
  const specs = [];
  const seenLabels = new Set();
  const pushSpec = (label, value) => {
    const cleanLabel = clean(label);
    const cleanValue = clean(value);
    if (cleanLabel === null || cleanValue === null) return;
    const key = cleanLabel.toLowerCase();
    if (seenLabels.has(key)) return;
    seenLabels.add(key);
    specs.push({ label: cleanLabel, value: cleanValue });
  };

  const cellSelector = typeof cfg.specCells === 'string' ? cfg.specCells : '.pinfo-cell';
  const rowSelector = typeof cfg.specRows === 'string' ? cfg.specRows : '.specs table tr';
  document.querySelectorAll(cellSelector).forEach((cell) => {
    pushSpec(textOf(cell.querySelector('.pinfo-label')), textOf(cell.querySelector('.pinfo-value')));
  });
  document.querySelectorAll(rowSelector).forEach((row) => {
    const cells = row.querySelectorAll('td');
    if (cells.length >= 2) pushSpec(textOf(cells[0]), textOf(cells[1]));
  });
  // 新版导购站：规格在普通 <table> 的 tr/td 中。
  if (specs.length === 0) {
    const tableRowSelector = typeof cfg.specTableRows === 'string' ? cfg.specTableRows : 'table tr';
    document.querySelectorAll(tableRowSelector).forEach((row) => {
      const cells = row.querySelectorAll('td, th');
      if (cells.length >= 2) pushSpec(textOf(cells[0]), textOf(cells[1]));
    });
  }

  // 图片：优先页面脚本里的完整图集（G_IMAGES），再退到 gallery 内的 img，最后扫全页。
  const imageUrls = [];
  const seenUrls = new Set();
  const addUrl = (value) => {
    if (typeof value !== 'string') return;
    const raw = value.trim();
    if (raw === '' || raw.startsWith('data:')) return;
    try {
      const absolute = new URL(raw, window.location.href).href;
      if (!seenUrls.has(absolute)) {
        seenUrls.add(absolute);
        imageUrls.push(absolute);
      }
    } catch {
      // 非法 URL 直接忽略。
    }
  };
  const addFromImg = (img) => {
    addUrl(img.getAttribute('data-src'));
    addUrl(img.getAttribute('data-original'));
    addUrl(img.getAttribute('data-lazy-src'));
    const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset');
    if (srcset) addUrl(srcset.split(',')[0].trim().split(/\s+/)[0]);
    addUrl(img.getAttribute('src'));
  };

  try {
    if (typeof G_IMAGES !== 'undefined' && Array.isArray(G_IMAGES)) {
      G_IMAGES.forEach(addUrl);
    }
  } catch {
    // G_IMAGES 不存在时走 DOM。
  }

  const gallerySelector = typeof cfg.galleryImages === 'string' ? cfg.galleryImages : '#gallery img, .gallery img';
  document.querySelectorAll(gallerySelector).forEach(addFromImg);

  const beforeFallback = imageUrls.length;
  const allImagesSelector = typeof cfg.allImages === 'string' ? cfg.allImages : 'img';
  if (beforeFallback === 0) {
    // 页面上没有图集时兜底扫全站 img（后续仍受主机白名单/尺寸限制）。
    document.querySelectorAll(allImagesSelector).forEach(addFromImg);
    const include = typeof cfg.imageUrlIncludes === 'string' ? cfg.imageUrlIncludes : '';
    if (include) {
      for (let i = imageUrls.length - 1; i >= beforeFallback; i -= 1) {
        if (!imageUrls[i].includes(include)) imageUrls.splice(i, 1);
      }
    }
  }

  // 视频：详情页可能带车况/实车视频（video 标签、og:video、a[href$=.mp4]、脚本里的 mp4 链接）。
  const videoUrls = [];
  const seenVideos = new Set();
  const addVideo = (value) => {
    if (typeof value !== 'string') return;
    const raw = value.trim();
    if (raw === '' || raw.startsWith('data:') || raw.startsWith('blob:')) return;
    try {
      const absolute = new URL(raw, window.location.href).href;
      if (!/^https:\/\//i.test(absolute)) return;
      if (!/\.(mp4|mov|m3u8)(\?|#|$)/i.test(absolute)) return;
      if (!seenVideos.has(absolute)) {
        seenVideos.add(absolute);
        videoUrls.push(absolute);
      }
    } catch {
      // 忽略非法 URL。
    }
  };
  document.querySelectorAll('video').forEach((video) => {
    addVideo(video.currentSrc);
    addVideo(video.getAttribute('src'));
    addVideo(video.getAttribute('data-src'));
    video.querySelectorAll('source').forEach((source) => {
      addVideo(source.getAttribute('src'));
      addVideo(source.getAttribute('data-src'));
    });
  });
  ['og:video', 'og:video:url', 'og:video:secure_url', 'twitter:player:stream'].forEach((prop) => {
    document.querySelectorAll(`meta[property="${prop}"], meta[name="${prop}"]`).forEach((meta) => addVideo(meta.content));
  });
  document.querySelectorAll('a[href]').forEach((anchor) => {
    const href = anchor.getAttribute('href') || '';
    if (/\.(mp4|mov|m3u8)(\?|#|$)/i.test(href)) addVideo(href);
  });
  document.querySelectorAll('script:not([type="application/ld+json"])').forEach((script) => {
    const text = script.textContent || '';
    if (!/mp4|mov/i.test(text)) return;
    const matches = text.match(/https?:\/\/[^"'\s<>]+?\.(?:mp4|mov)(?:\?[^"'\s<>]*)?/gi) || [];
    matches.slice(0, 8).forEach((m) => addVideo(m));
  });

  return { pageTitle, title, vin, price, specs, imageUrls, videoUrls };
}
