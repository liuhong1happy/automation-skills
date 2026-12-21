# auto24.listing_publish

在 AUTO24 四国站（`auto24ci` / `auto24ma` / `auto24sn` / `auto24za`）填写并提交
「Sell Your Car」回电线索表单。

> **注意**：AUTO24 这 4 个站公开表单是卖车回电线索（提交后站点电话联系），
> 不是公开车源广告；`auto24.rw` 是另一套 Next.js 表单且明确拒绝首次登记在海外
> 的车辆（`Auto24 cannot accept a vehicle that was first registered abroad`），
> 因此不在支持范围。

## 行为

1. 有头 Chrome 打开 `<origin>/en/sell-car`（za 为 `/sell-car`）；
2. 第 1 步选择 品牌 → 车型 → 年份 → 里程区间（由 `mileageKm` 映射）→ 变速箱 →
   燃料 → 车况；
3. 第 2 步填联系人姓名、切换电话国家码并填号码，校验号码有效；
4. `dryRun=true`（默认）：两步填完并截图 `step1.png` / `step1-filled.png` /
   `step2-filled.png` / `preview.png`，不点击提交；
5. `dryRun=false`：点击 `GET A CALLBACK`，POST `/api/selling-cars` 2xx 为成功，
   4xx 抛 `submit_failed`，无响应/5xx 抛 `post_unknown`。

## 常用参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `site` | 必填 | `auto24ci` / `auto24ma` / `auto24sn` / `auto24za` |
| `make` / `model` | 必填 | 品牌 / 车型（下拉按文字模糊匹配，自动输入搜索） |
| `year` / `mileageKm` | 必填 | 年份 / 里程（公里，映射到站点 4 个区间） |
| `transmission` | `automatic` | `automatic` / `manual` |
| `fuel` | `petrol` | `petrol` / `diesel` / `hybrid` / `phev` / `electric` / `other` |
| `condition` | `good` | `good` / `excellent` / `average` / `damaged` |
| `contactName` | `刘红` | 联系人姓名 |
| `phone` | 必填 | 必须带国际区号，如 `+8613648091632` |
| `dryRun` | `true` | 默认只预览 |

## 测试

```bash
node --test skills/auto24.listing_publish/test/lib.test.mjs
```
