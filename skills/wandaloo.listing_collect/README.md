# wandaloo.listing_collect

只读车源采集 skill（P0 批次 C，Africa 交易平台）。直连 fetch，不启动浏览器、不登录、不发帖；输出统一市场信号 `items[]`（字段与 manifest 的 description/outputs 一致）。

## 运行

```bash
node --test skills/wandaloo.listing_collect/test/lib.test.mjs
```

## 参数

`url` / `urls`（最多 20 个）、`maxItems`（1–200，默认 20）、`maxPages`（1–20，默认 1）、`timeoutMs`（5000–600000，默认 120000）、`headless`（兼容参数，默认 true，当前不启动浏览器）、`includeDetails`（默认 true，逐条打开详情页补充描述/参数）

错误码：`invalid_params` / `url_not_allowed` / `page_load_timeout` / `selector_timeout` / `need_human` / `rate_limited`；0 条结果返回 `count=0`。
