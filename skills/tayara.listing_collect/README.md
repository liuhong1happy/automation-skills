# tayara.listing_collect

只读采集 Tayara（<https://www.tayara.tn>）突尼斯汽车分类列表，输出统一市场信号 `items[]`。

- 站点：`tayara.tn` / `www.tayara.tn` 的 `/listing/...` 列表页，默认 `https://www.tayara.tn/listing/c/vehicules/voitures/`；国家 TN，语言 fr，币种 TND。
- 数据来源：`<script id="__NEXT_DATA__">` → `props.pageProps.searchedListingsAction.newHits`（30 条/页），翻页参数 `?page=N`；详情链接统一生成 `https://www.tayara.tn/item/<id>/`。
- 抓取方式：纯 HTTP `fetch` 优先；仅 403 / Cloudflare 挑战时懒加载 Chrome（`ctx.sdk.launchChrome` + `accountRef` profile，`headless` 默认 true），仍被拦抛 `need_human`。
- 价格：`price` 保留源数值（0/空记 `null`，不臆测「千」单位），`currency` 为 `TND`。
- 输出：`{ site: 'tayara', items, count, totalCount, pagesFetched }`，条目 `site` 固定 `tayara`。
- 错误码：`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human` / `rate_limited` / `browser_launch_failed`。0 条结果为 `count=0`。
- 测试：`node --test test/lib.test.mjs`
