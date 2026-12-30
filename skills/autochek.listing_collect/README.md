# autochek.listing_collect

只读采集 Autochek（<https://www.autochek.africa>）左舵国家站在售车辆列表，输出统一市场信号 `items[]`。

- 站点与币种：`ng`（NG / NGN / en）、`gh`（GH / GHS / en）、`ci`（CI / XOF / fr）默认启用；`sn`（XOF）、`ma`（MAD）、`eg`（EGP）预留（2026-12-30 实测重定向 `/welcome`，显式指定会报 `selector_timeout`）。`ug` / `ke` 等右舵站拒绝。
- 数据来源：列表页 `<script id="__NEXT_DATA__">` → `props.pageProps.cars.result`（每页约 23 条）；翻页参数 `?page_number=N`；列表缺字段时用详情页 JSON-LD `Product` 兜底（`detailFallback`，默认 true）。
- 抓取方式：纯 HTTP `fetch` 优先；仅 403 / Cloudflare 挑战时懒加载 Chrome（`ctx.sdk.launchChrome` + `accountRef` profile，`headless` 默认 true），仍被拦抛 `need_human`。
- 输出：`{ site: 'autochek', items, count, perSite }`，条目 `site` 固定 `autochek`，`countryCode` / `currency` / `language` 按国家站填写。
- 错误码：`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human` / `rate_limited` / `browser_launch_failed`。0 条结果为 `count=0`。
- 测试：`node --test test/lib.test.mjs`
