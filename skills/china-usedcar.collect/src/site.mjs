// 站点配置：china-usedcar.com（独立站 / 自有出口站）
//
// 选择器于 2026-11-18 对真实详情页验证：
//   https://www.china-usedcar.com/en/vehicle/LVGDC46A3EG594515
//   h1 标题、.pinfo-id VIN、.pinfo-price-main/CAR_PRICE 价格、
//   .pinfo-cell + .specs table tr 规格、G_IMAGES / .gallery img 图片。

export const site = Object.freeze({
  id: 'china-usedcar',
  label: 'China Used Car',

  /** 允许打开的详情页主机（只处理本独立站）。 */
  hosts: Object.freeze(['china-usedcar.com', 'www.china-usedcar.com']),

  /** 详情页路径：/<lang>/vehicle/<VIN>。 */
  vehiclePath: /^\/([A-Za-z]{2,5})\/vehicle\/([A-Za-z0-9]+)\/?$/,

  /** 图片 CDN 白名单：站点自有图片落在这些主机上。 */
  imageHosts: Object.freeze([
    'china-usedcar.com',
    'www.china-usedcar.com',
    'static.aispeak.com.cn',
    'assets-dfc.souche.com',
    'pic.chaboshi.cn',
  ]),

  /** 详情页公开访问，默认无头。 */
  headlessDefault: true,

  /** 传给页面上下文提取脚本的选择器。 */
  selectors: Object.freeze({
    title: ['h1', '.pinfo-title'],
    vin: ['.pinfo-id'],
    price: ['.pinfo-price-main'],
    specCells: '.pinfo-cell',
    specRows: '.specs table tr',
    galleryImages: '#gallery img, .gallery img',
    allImages: 'img',
  }),
});
