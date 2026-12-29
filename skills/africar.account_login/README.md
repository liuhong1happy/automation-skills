# africar.account_login

AfriCar Group 20 个国家站 + CarYange（共 21 站）的**登录自检**与**人工验证协作** skill。

- `action=check`：逐站用持久 Chrome profile 打开 dashboard，只读判断是否已登录，不提交凭据。
- `action=login`：未登录时自动用本机保存的凭据登录（勾选「记住我」），最后回 dashboard 复核。
- 遇到 Cloudflare / Turnstile / 验证码：单站有头模式会关闭本次浏览器，并用脱离任务进程组的**持久 Chrome 窗口**保留验证页面后返回 `need_human`；人工或外部 AI 用 `system.remote_ui` 截图 + 点击/粘贴完成验证后，重新执行 `action=login` 复核（runner 任务是串行的，不能在同一任务里等待第二个任务）。

## 站点

`cargambia / carliberia / angolacar / carisowo / carmunu / carsugu / carsuq / cargebeya / gaadhi / carasigbe / carguinee / carkugura / fiarakodia / mobili / carisoko / voituresci / carghana / carsierraleone / carniger / carcameroun / caryange`

每站默认 profile：`africar-<site>`（例如 `africar-carsugu`）。

## 前置条件

1. **站点口令**写入本机 `~/.ops/secrets/sites.json`（600），skill 不打印、不返回密码：

   ```json
   {
     "registration": { "username": "liuhong1.happy@gmail.com", "password": "<口令>" }
   }
   ```

   读取优先级：`sites.json[<site>]` → `sites.json[registration]` → 任一 AfriCar 站中 `username` 与 `email` 相同的条目。
   也可通过任务参数 `password` 临时传入（只在内存中使用）。

2. 需要人工验证的终端需具备 `system.remote_ui` 所需权限：
   - 系统设置 → 隐私与安全性 → **屏幕录制**（observe 截整屏）
   - 系统设置 → 隐私与安全性 → **辅助功能**（act 鼠标/键盘）
   两项都授权给运行 ops-runner 的终端 App；授权后通过平台任务调用（ops-runner 上下文）才会生效。

## 参数（常用）

| 参数 | 默认 | 说明 |
|---|---|---|
| `action` | `check` | `check` 只检查；`login` 未登录时自动登录 |
| `site` | `all` | 单站 key 或 `all`（批量检查全部 21 站） |
| `email` | 空 | 登录邮箱；不传时用 sites.json 的 username |
| `password` | 空 | 可选；不传时读 sites.json |
| `accountRef` | `africar-<site>` | 仅单站可用 |
| `headless` | `false` | 需要 `system.remote_ui` 人工验证时必须 `false` |
| `autoLogin` | `true` | `login` 动作是否自动提交凭据 |
| `leaveOpen` | `true` | 单站有头遇验证时是否保留持久 Chrome 窗口供 `system.remote_ui` 操作 |
| `timeoutMs` | `600000` | 整体执行预算；批量 21 站建议 ≥ 600000 |

## 基本用法

### 1) 全站登录自检（批量，不弹窗等待）

```json
{
  "skillId": "africar.account_login",
  "params": { "action": "check", "site": "all", "headless": true, "timeoutMs": 900000 }
}
```

返回 `results[]` 每站 `status`：`logged_in | logged_out | need_human | error`，以及汇总
`loggedInCount / loggedOutCount / needHumanCount / failedCount`。批量遇到挑战不会等待，直接记 `need_human` 继续下一站。

### 2) 单站登录并协作过验证

1. 在目标终端发起登录任务（保持 `headless=false`，给足 `verifySeconds`）：

```json
{
  "skillId": "africar.account_login",
  "params": {
    "action": "login",
    "site": "carsugu",
    "headless": false,
    "verifySeconds": 180,
    "timeoutMs": 300000
  }
}
```

2. 若该站出现 Cloudflare/Turnstile/验证码，任务会返回 `need_human`，关闭本次浏览器并启动一个脱离任务进程组的持久 Chrome 窗口停在验证页；结果里带 `persistentChrome` 和 `remoteUi` 指引。

3. 同时对**同一终端**调用 `system.remote_ui`：

```json
{ "skillId": "system.remote_ui", "params": { "action": "observe", "dryRun": true } }
```

读取返回的整屏截图，定位验证框/验证码/登录按钮坐标。

4. 派发点击/粘贴（坐标按 observe 截图逻辑尺寸 1:1）：

```json
{
  "skillId": "system.remote_ui",
  "params": {
    "action": "act",
    "commands": ["click 640 420", "wait 1500"],
    "dryRun": false
  }
}
```

   需要输入文本时优先 `paste`（先写剪切板再 Cmd+V）：
   `"commands": ["click 640 500", "paste <文本>", "key enter"]`

5. 验证通过后，重新执行 `action=login`（同一 site）；skill 会先关闭上次保留的 Chrome 窗口，再用同一持久 profile 重新打开并复核 dashboard 登录态（Cloudflare clearance 已保存在 profile 中）。若又出现验证，重复步骤 2–4。

> 提示：`system.remote_ui act dryRun=false` 会触发平台高危告警，属预期行为。
> 若 observe 返回 `screen_permission_denied`，先在该终端授权屏幕录制后重试。

## 行为

1. 打开站点 dashboard（`/<lang>/dashboard`）判断登录态；出现退出链接即 `logged_in`。
2. `action=login` 且未登录：读取本机凭据 → 打开登录页 → 填写邮箱/密码 → 勾选「记住我」→ 提交。
3. 结果判定：
   - 登录成功并在 dashboard 复核通过 → `logged_in`，`loginAttempted=true`；
   - 口令错误 → `login_failed`；
   - Cloudflare/验证码 → 单站有头保留持久 Chrome 窗口并返回 `need_human`，按上面 `system.remote_ui` 流程协作验证；
   - 其它网络/页面问题 → `page_load_timeout` / `check_failed`。
4. 批量 `site=all` 始终逐站返回结果，不因单站失败中断后续站点。

## 测试

```bash
node --test skills/africar.account_login/test/lib.test.mjs
```
