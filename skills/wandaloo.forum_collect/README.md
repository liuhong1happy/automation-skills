# wandaloo.forum_collect

只读采集 Wandaloo 论坛（`https://www.wandaloo.com/forum/`，摩洛哥，MA / fr）公开评论中的求购/采购意向帖。

- 纯 HTTP SSR 抓取，不登录、不注册、不发帖、不提交任何表单。
- 分页：首页 `/forum/`，第 N 页 `/forum/N.html`（每页约 10 条评论，共约 100 页）。
- 默认 `wantedOnly=true`：按法语求购/采购模式过滤，返回 `relationType=buy/procurement`；`wantedOnly=false` 返回全部评论。
- 输出 `{ site:'wandaloo', items[], count, pagesFetched, scannedComments }`，统一市场信号 item 字段，`sourceType='forum_post'`。
- 0 条结果返回 `count=0`；`maxPages` 内未命中足够条数会继续翻页扫描。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `url` | `https://www.wandaloo.com/forum/` | 起始页（`/forum/` 或 `/forum/<N>.html`） |
| `urls` | — | 多个起始页（最多 20 个） |
| `maxItems` | 20 | 最多返回条数（1–200） |
| `maxPages` | 5 | 每个起始页最多翻页数（1–100） |
| `wantedOnly` | true | 是否只返回求购/采购帖 |
| `headless` | true | 兼容参数；当前纯 HTTP 不启动浏览器 |
| `timeoutMs` | 120000 | 执行预算（5000–600000） |

## 测试

```bash
node --check skills/wandaloo.forum_collect/src/lib.mjs
node --check skills/wandaloo.forum_collect/src/skill.mjs
node --test skills/wandaloo.forum_collect/test/lib.test.mjs
```
