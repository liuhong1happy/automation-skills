# carxus.listing_collect

只读采集 carxus.com（www.carxus.com，尼日利亚/加纳二手车与进口车门户，ASP.NET MVC SSR）车辆搜索结果与详情，输出统一市场信号 `items[]`（`site=carxus`，`language=en`，`countryCode` 按车辆所在地，`currency` 随地区币种）。

## 抓取方式

- 纯 HTTP SSR（Node 内置 `fetch`），不启动 Chrome、不登录、不提交表单。
- 默认入口 `https://www.carxus.com/en/Inventory/Search?page=1&pageSize=20`，按 `page=N&pageSize=20` 翻页（页面 `Total records` 2026-12-30 实测 21270 条）。
- 解析 `div.c_SearchCar` 卡片：详情链接 `/en/Inventory/Vehicle/{Year-Make-Model-id}`、标题、所在地、里程、三币种价格块（`c_Currency_US_DOLLARS`/`c_Currency_NAIRA`/`c_Currency_GHS`）、卖家主页 slug。
- 不解析/不解密页面 `c_dcd` 包裹的加密卖家电话与 VIN。
- `urls` 可传详情页，抓 `veh-main-header` 标题/价格与 `veh-details-title/value` 字段（里程、车身、变速箱、燃料、发动机、颜色等）。
- `/rss.xml` 实测为站点文章 RSS（0 条车辆条目），不使用。

## 价格与地区

- 卡片同时给出 USD/NGN/GHS 三币种价格；按车辆所在地取对应价格：`US→USD`、`NG→NGN`、`GH→GHS`，缺则回退 USD/NGN/GHS；三币种原值保存在 `raw.priceUsd/priceNgn/priceGhs`。
- `country` 参数仅在未提供 `urls` 时用于默认搜索页：`ng`→`country=151`、`gh`→`country=78`、`all` 不加过滤（默认首页返回最新更新，可能含美国车商库存）。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `urls` | 默认搜索页 | 搜索页或详情页，最多 20 个 |
| `country` | `all` | `all` / `ng` / `gh`（仅作用于默认搜索页） |
| `maxItems` | 20 | 最多条数，1–200 |
| `maxPages` | 1 | 最多翻页数，1–50 |
| `headless` | true | 保留兼容参数（不启动浏览器） |
| `timeoutMs` | 120000 | 执行预算，5000–600000 |

## 输出

`{ site:'carxus', url, urls, items, count, totalCount }`

- `items[]`：`{site, sourceType:'listing', url, postedAt, authorName:null, authorUrl:null, countryCode, language:'en', text, title, brand, model, year, price, currency, condition, relationType, confidence, evidenceUrl, raw}`
- `raw`：`{site, domain, vehicleId, slug, location, mileage, bodyType, transmission, fuel, engine, color, priceText, priceUsd, priceNgn, priceGhs, postedAtText, dealerSlug, detailFetched}`
- 0 条结果返回 `count=0`；页面正常但结构异常抛 `selector_timeout`。

## 错误码

`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human`（HTTP 403 或人机验证页）/ `rate_limited`（HTTP 429 或限流提示）。

## 测试

```bash
node --test
```

`test/fixtures/listing.html`、`detail.html` 取自 2026-12-30 实测 `www.carxus.com` 页面裁剪。
