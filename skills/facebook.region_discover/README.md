# facebook.region_discover@0.2.0

当运营账号的 following / friends 在目标国家覆盖不足时，按 **国家 / 城市 / 关键词** 在 Facebook 搜索车商主页、个人主页和群组，输出候选清单，供 `facebook.market_scan`、`facebook.join_groups` 或人工筛选使用。

**只读**：不关注、不加好友、不点赞、不评论、不发私信、不点提交类按钮。不实现验证码识别/绕过或反爬对抗。

## 用法

```json
{
  "countries": ["NG", "GH"],
  "cities": ["Lagos", "Accra"],
  "keywords": ["Used Car Nigeria", "car dealers Lagos"],
  "targets": ["groups"],
  "maxCandidates": 100,
  "maxGroups": 20,
  "headless": false,
  "timeoutMs": 900000,
  "minDelayMs": 3000,
  "maxDelayMs": 8000,
  "pagePauseMs": 2000
}
```

`countries`（ISO 3166-1 alpha-2）、`keywords`、`groups` **三者任一**即可驱动；只给 `keywords` 时不要求国家，也不做地理限定。

- 不传 `cities` 时用英文国名做地理限定词（如 `car dealer Nigeria`），输出的 `city` 为 `null`，不把国名伪装成城市。
- 显式传入的 `keywords` **原样使用**（不翻译、不扩展、不追加城市/国名）；不传 `keywords` 时按国家语言包生成查询词，语言包词条才拼地理限定词。
- `targets` 选择搜索目标：`groups` / `pages` / `people`，默认三类全开；只扩车商群时传 `["groups"]`。显式 `groups` 要求 `targets` 包含 `groups`。
- 指定 `groups` 时只做群内搜索（`/groups/<id>/search/?q=`），不再跑通用群组搜索；群组按 `maxGroups` 限制，超限直接 `invalid_params`。

## 查询计划

语言包覆盖 12 种语言：`en / fr / pt / ar / sw / vi / id / th / ms / ru / uz / kk`。国家到语言的映射在 `src/params.mjs` 的 `COUNTRY_PROFILES` 里，未收录的国家按英语处理。

每个「国家 × 城市（或国名）× 语言」按 `targets` 生成主查询（默认三条）：

| 入口 | 默认查询词 |
|---|---|
| `https://www.facebook.com/search/pages/?q=` | 语言包 `dealer[0]` 或 `keywords[0]` |
| `https://www.facebook.com/search/people/?q=` | `dealer[1]` 或 `keywords[1]` / `keywords[0]` |
| `https://www.facebook.com/search/groups/?q=` | `group[0]` 或 `keywords[0]` |

随后追加剩余 `keywords` 与 `dealer` 词条做补充查询。计划有 **60 页硬上限**；同一 `target + 查询文本` 只保留第一次出现，先出现的国家/城市作为归属。

## 采集节奏与风控

- 单线程、单页面，所有搜索串行 `await`，禁止并发。
- 搜索页之间随机等待 `minDelayMs`–`maxDelayMs`（默认 3–8 秒）。
- 每页滚动 2–4 次，每次滚动后等待 `pagePauseMs`（默认 2 秒）并重新抽取。
- 达到 `maxCandidates`（默认 100，上限 300）立即停止。
- 登录墙 / checkpoint / 验证码 / 限流或风控文案命中时立即 `need_human` 并停，不重试、不绕过；群组无权访问记入 `skipped`。
- 0 条候选不是成功：抛 `no_candidates_found`，除非因超时先退出（`page_load_timeout`）。

## 输出

```json
{
  "site": "facebook.com",
  "countries": ["NG"],
  "cities": ["Lagos"],
  "maxCandidates": 100,
  "searched": 10,
  "groupsScanned": 0,
  "candidates": [
    {
      "uid": "1000012345",
      "name": "John Autos",
      "profileUrl": "https://www.facebook.com/profile.php?id=1000012345",
      "pageUrl": null,
      "candidateType": "dealer",
      "countryCode": "NG",
      "city": "Lagos",
      "memberCount": null,
      "matchedKeywords": ["auto dealer"],
      "evidenceUrl": "https://www.facebook.com/search/people/?q=auto%20dealer%20Lagos",
      "source": "query",
      "confidence": 0.9
    }
  ],
  "candidateCount": 1,
  "candidateUrls": [
    "https://www.facebook.com/profile.php?id=1000012345"
  ],
  "skipped": [{"stage": "search", "target": "a1b2c3d4e5", "reason": "search_empty"}],
  "tookMs": 123456
}
```

约定：

- `candidateType` 只能是 `dealer / importer / group / unknown`；由名称与卡片文本按语言包词典判定，群组链接直接归为 `group`。
- `profileUrl` 与 `pageUrl` 互斥；个人主页为空时两者都为 `null`。群组候选没有个人主页，群组地址放在 `pageUrl`。
- `uid` 只来自链接里的数字 ID 或 slug；抽不到为 `null`。
- `countryCode` / `city` 只来自查询上下文，不从资料猜测；`matchedKeywords` 只收名称或卡片文本中实际出现的词条。
- 群组候选额外输出 `memberCount`：只在卡片明确显示成员数时解析（`1.2K members` / `12,345 Members` / `1.5万成员` / `1 234 membres` 等），否则为 `null`，不臆造；非群组候选恒为 `null`。
- 所有 URL 在输出前校验为 https 的 facebook.com 家族地址，不合格置 `null`。
- `confidence` 是可见证据的确定性启发式（身份链接 0.45、姓名 0.15、命中词每条约 0.1、类型明确 0.1、国家/城市各 0.05，上限 0.99），不是模型判断。
- 结果按 `confidence` 降序，再按 `name` / `uid` 升序（`null` 排后），最多 `maxCandidates`。
- `candidateUrls` 是可直接交给 pipeline 下一步 `facebook.market_scan.profileUrls` 的地址清单：只包含 `candidateType` 为 `dealer` / `importer` 且 `profileUrl` 为合法 `https://…facebook.com` 地址的候选，按 `confidence` 降序、URL 去重，最多 `maxCandidates` 条。群组、`unknown`、只有 `pageUrl` 的候选不会进入该字段。
- 日志与 `skipped.target` 只使用 URL 的 sha256 前 10 位，不打印昵称或完整主页 URL。

## 错误码

除契约内置的 `need_human` / `page_load_timeout` / `browser_launch_failed` 外：

- `invalid_params`：参数校验失败（含 countries/groups/keywords 全空、targets 非法、groups 超过 maxGroups、节奏参数越界）。
- `url_not_allowed`：群组或搜索 URL 不是允许的 Facebook https 地址。
- `no_candidates_found`：搜索页可访问但 0 条候选，区别于成功空结果。

## 纯函数与测试

`src/params.mjs` 不依赖浏览器、网络或 sidecar 内部模块，以下函数可离线单测：

`normalizeParams` / `buildQueries` / `parseSearchUrl` / `parseGroupUrl` / `parseIdentityUrl` / `parseMemberCount` / `normalizeCandidate` / `inferCandidateType` / `buildResult`。

```bash
node --test skills/facebook.region_discover/test/*.test.mjs
node --check skills/facebook.region_discover/src/skill.mjs
python3 -m json.tool skills/facebook.region_discover/manifest.json > /dev/null
```
