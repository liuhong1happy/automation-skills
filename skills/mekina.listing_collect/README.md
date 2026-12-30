# mekina.listing_collect

只读采集 Mekina（<https://www.mekina.net>，埃塞俄比亚）二手车列表，输出统一市场信号 `items[]`。

- 站点：`mekina.net` / `www.mekina.net`；默认直接 GET 公开 API
  `https://www.mekina.net/api/cars/search?meta=1&page=1&pageSize=20&sortBy=default`（匿名可访问，纯 HTTP 优先）。
- 翻页参数 `page=N`（每页 20 条），过滤参数（如 `brand`）从 `url`/`urls` 的查询串原样透传。国家 ET，语言 en，币种 ETB。
- 解析：`extractMekinaPage` 兼容数组根、`{cars}`、`{data:[...]}`、`{data:{cars/results/items}}`、`{results/items/listings/records/rows}` 等外形；字段兼容 `brand/make` 字符串或 `{name}`、`price` 数字/字符串/`{amount,currency}`、`city/location` 字符串或对象。
- 抓取方式：HTTP 返回 403 / Cloudflare 挑战时才懒加载 Chrome（先开 `/cars/search` 再同源 `fetch` API，`accountRef` profile，`headless` 默认 true），仍被拦抛 `need_human`。
- 输出：`{ site: 'mekina', items, count, totalCount, pagesFetched }`，条目 `site` 固定 `mekina`。
- 错误码：`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human` / `rate_limited` / `browser_launch_failed`。0 条结果为 `count=0`。
- 测试：`node --test test/lib.test.mjs`（`test/fixtures/mekina_page1.json` 为按调研整理的结构样例，非线上实测响应；2026-12-30 从开发机直连 mekina 被 Cloudflare 403 拦截）。
