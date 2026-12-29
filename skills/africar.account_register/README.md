# africar.account_register

在 AfriCar Group 20 个国家站及 CarYange（纳米比亚）上自动注册账号并确认登录态。

## 站点

`cargambia / carliberia / angolacar / carisowo / carmunu / carsugu / carsuq / cargebeya / gaadhi / carasigbe / carguinee / carkugura / fiarakodia / mobili / carisoko / voituresci / carghana / carsierraleone / carniger / carcameroun / caryange`

注册入口统一为 `https://<站点>/<lang>/users/sign_up?type=email`（Devise `form#new_user`）。

## 前置条件

1. **站点口令**：写入本机 `~/.ops/secrets/sites.json`（600），skill 不回传、不打印密码。
   读取优先级：
   - `sites.json[<site>]`（该站已有条目）
   - `sites.json[registration]`（通用注册账号）
   - 任一 AfriCar 国家站中 `username` 与 `email` 相同的条目（现有站共用同一口令）

   ```json
   {
     "registration": { "username": "liuhong1.happy@gmail.com", "password": "<口令>" }
   }
   ```

2. **Gmail 网页登录态 profile**（仅当站点要求邮箱确认时才需要）：

   ```bash
   ops-runner login --account gmail-main --url https://mail.google.com/ --timeout-min 15
   ```

   在弹出的 Chrome 里登录 Gmail，之后 skill 会用 `gmail-main` profile 搜索站点邮件，
   提取确认链接/验证码并完成激活。不读取 Gmail 密码，不保存邮件正文。

## 参数（常用）

| 参数 | 默认 | 说明 |
|---|---|---|
| `site` | 必填 | 21 站之一 |
| `email` | 必填 | 注册邮箱（同时是激活邮件收件地址） |
| `name` | `刘红` | 注册姓名/Prénom |
| `phone` | 空 | 可选电话 |
| `accountRef` | `africar-<site>` | 该站持久 Chrome profile |
| `gmailProfile` | `gmail-main` | 已登录 Gmail 的持久 profile |
| `autoActivate` | `true` | 需邮箱确认时自动读取激活邮件 |
| `headless` | `false` | 默认有头（便于过 Cloudflare Turnstile）；非 CF 站可设 `true` |
| `activationTimeoutSec` | `120` | 等激活邮件秒数 |

## 行为

1. 打开该站 dashboard：profile 已登录 → 直接返回 `alreadyLoggedIn=true`（幂等）。
2. 打开注册页，填姓名/邮箱/电话/密码/确认密码，勾选条款，提交。
3. 结果判定：
   - 跳到 dashboard / 出现退出链接 → 注册并登录成功 `createdThisRun=true`；
   - 邮箱已注册（“n'est pas disponible”等）→ 自动用本机口令登录，`alreadyRegistered=true`；
   - 提示需邮箱确认 → 通过 Gmail 网页 profile 搜索并打开激活链接（或填验证码），再登录；
   - Cloudflare/验证码等待人工点击超过 150 秒 → `need_human`。
4. 登录时自动勾选「记住我」（Devise `remember_user_token`），Chrome 关闭后登录态仍保留。
5. 最后在 dashboard 复核退出链接，确认登录态。

**实测（2026-12-21）**：AfriCar 站点注册成功后直接 302 到 `/<lang>/dashboard`
（“Signé avec succès.”），不发送/不需要激活邮件；`carsugu` 邮箱已注册路径与 `carsuq`
全新注册路径均通过。激活邮件读取模块用 `gmail-main` profile 对真实 Gmail 做过搜索/打开/链接提取测试。

## Cloudflare 站点（carghana / carcameroun 等）

遇到 Cloudflare 托管挑战（页面一直显示“正在进行安全验证”或“请稍候…”）时：
1. 有头模式（`headless=false`）会先等待约 12 秒尝试自动通过；
2. 仍未通过时，skill 会关闭本次浏览器，并启动一个**脱离任务进程组的持久 Chrome 窗口**停在验证页，返回 `need_human`（result 内附 `persistentChrome` 与 `remoteUi`）；
3. 对同一终端调用 `system.remote_ui observe` 截图 → `act` 点击 Turnstile 验证框；
4. 验证通过后重新运行本 skill（相同 `site`/`accountRef`）：skill 会先关闭保留窗口并继续注册，`cf_clearance` 保存在 profile 中。
5. `headless=true` 时遇到挑战直接返回 `need_human`。

## 测试

```bash
node --test skills/africar.account_register/test/lib.test.mjs
```
