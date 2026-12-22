// 站点配置：sinoautocars.com（独立站 / 自有出口站）
//
// 选择器于 2026-11-18 对真实详情页验证；2026-12 新版导购站为客户端渲染，
// 等 h1 可见后再抽取，并兼容普通 <table> 规格行与 /car/photos/ 图片路径。

export const site = Object.freeze({
  id: 'sinoautocars',
  label: 'SinoAutoCars',

  /** 允许打开的详情页主机（只处理本独立站）。 */
  hosts: Object.freeze(['sinoautocars.com', 'www.sinoautocars.com']),

  /** 详情页路径：/<lang>/vehicle/<VIN>。 */
  vehiclePath: /^\/([A-Za-z]{2,5})\/vehicle\/([A-Za-z0-9]+)\/?$/,

  /** 图片 CDN 白名单：与 china-usedcar 共用后端与对象存储。 */
  imageHosts: Object.freeze([
    'sinoautocars.com',
    'www.sinoautocars.com',
    'static.aispeak.com.cn',
    'assets-dfc.souche.com',
    'pic.chaboshi.cn',
  ]),

  /** 详情页公开访问，默认无头。 */
  headlessDefault: true,

  /** 新导购站客户端渲染，等 h1 出现再抽取（旧版静态页同样有 h1）。 */
  waitForSelector: 'h1',

  /** 传给页面上下文提取脚本的选择器。 */
  selectors: Object.freeze({
    title: ['h1', '.pinfo-title'],
    vin: ['.pinfo-id'],
    price: ['.pinfo-price-main'],
    specCells: '.pinfo-cell',
    specRows: '.specs table tr',
    specTableRows: 'table tr',
    galleryImages: '#gallery img, .gallery img',
    allImages: 'img',
    imageUrlIncludes: '/car/photos/',
  }),
});
