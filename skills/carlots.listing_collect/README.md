# carlots.listing_collect

只读采集 carlots.ng（尼日利亚二手车分类站；`www.carlots.ng` 与已 301 并入的 `carmart.ng` 统一到 `carlots.ng`）的在售车辆，输出统一市场信号 `items[]`（`site=carlots`，`countryCode=NG`，`language=en`，`currency=NGN`）。

## 抓取方式

- 纯 HTTP SSR（Node 内置 `fetch`），不启动 Chrome、不登录、不提交表单。
- 默认入口 `https://carlots.ng/cars`，翻页 `/cars/2`、`/cars/3`…；`maxPages` 控制页数。
- 首选解析 SSR 卡片 `li.listing`（标题/品牌/价格 `₦`/成色徽章 Tokunbo·Nigerian Used·Foreign Used/发布时间/地区/图片）；卡片缺失时用页面 `JSON-LD ItemList` 兜底。
- `urls` 可传详情页 `/cars/{slug}_i{id}`，抓取 `JSON-LD Vehicle`（型号/年份/里程/变速箱/燃料/车身/颜色/成色/价格/描述）+ DOM `div.field[data-spec]` 兜底。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `urls` | `["https://carlots.ng/cars"]` | 列表页或详情页，最多 20 个 |
| `maxItems` | 20 | 最多条数，1–200 |
| `maxPages` | 1 | 最多翻页数，1–20 |
| `headless` | true | 保留兼容参数（不启动浏览器） |
| `timeoutMs` | 120000 | 执行预算，5000–600000 |

## 输出

`{ site:'carlots', url, urls, items, count }`

- `items[]`：`{site, sourceType:'listing', url, postedAt, authorName:null, authorUrl:null, countryCode:'NG', language:'en', text, title, brand, model, year, price, currency, condition, relationType, confidence, evidenceUrl, raw}`
- `raw`：`{site, domain, adId, priceText, conditionText, postedAtText, locationText, imageUrl, mileage, transmission, fuel, bodyType, color, model, detailFetched, source}`
- 0 条结果返回 `count=0`；页面正常但结构异常抛 `selector_timeout`。

## 错误码

`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human`（HTTP 403 或人机验证页）/ `rate_limited`（HTTP 429 或限流提示）。

## 测试

```bash
node --test
```

`test/fixtures/listing.html`、`jsonld_only.html`、`detail.html` 取自 2026-12-30 实测 `carlots.ng` 页面裁剪。
