# coinafrique.listing_collect

只读采集 CoinAfrique 法语非洲国家站（`{cc}.coinafrique.com/categorie/voitures`）的汽车在售列表，输出统一市场信号 `items[]`（`site=coinafrique`，`language=fr`，国家/本币按站点）。

## 站点与市场

- 配置 17 国：`ci sn bj bf ml ne tg cm cg ga cd gn mg` + `cf td rw mr`。
- 2026-12-30 实测可访问 13 国（默认 `sites`）：`ci sn bj bf ml ne tg cm cg ga cd gn mg`；`cf/td/rw/mr` 子域当前 DNS 不解析，保留配置但不进默认值。
- 本币：WAEMU → XOF；CEMAC（cm/cg/ga）→ XAF；`cd` → CDF（站内常见 USD 标价，按文本识别）；`gn` → GNF；`mg` → MGA（另有 rw→RWF、mr→MRU 配置）。
- 纯 HTTP SSR 抓取（Node 内置 `fetch`），不启动 Chrome、不登录、不提交表单。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `sites` | 13 个实测可访问国家站 | 国家站枚举（见上） |
| `urls` | — | 覆盖默认列表页（最多 30 个），也可传 `/annonce/voitures/{slug}-{id}` 详情页；按主机归属到对应国家站；未传 `sites` 时只采 `urls` 涉及的站点 |
| `maxItems` | 20 | 每站最多条数，1–200 |
| `maxPages` | 1 | 每站最多翻页数，1–20（列表页 `?page=N`） |
| `headless` | true | 保留兼容参数（不启动浏览器） |
| `timeoutMs` | 180000 | 执行预算，5000–600000 |

## 输出

`{ site:'coinafrique', items, count, perSite }`

- `items[]`：`{site, sourceType:'listing', url, postedAt, authorName, authorUrl, countryCode, language, text, title, brand, model, year, price, currency, condition, relationType, confidence, evidenceUrl, raw}`
- `perSite[]`：`{site, siteKey, domain, countryCode, language, currency, url, count, status, error?}`；单站失败不拖垮其它站，全部失败抛首个错误码。
- 0 条结果返回 `count=0`；页面正常但结构异常抛 `selector_timeout`。

## 错误码

`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human`（HTTP 403 或人机验证页）/ `rate_limited`（HTTP 429 或限流提示）。

## 测试

```bash
node --test
```

`test/fixtures/listing.html`、`detail.html` 取自 2026-12-30 实测 `ci.coinafrique.com` 页面裁剪。
