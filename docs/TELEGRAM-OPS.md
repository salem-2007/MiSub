# Telegram 机器人 AI 运维管理

MiSub 的 Telegram Bot 在原有「推送通知 + 节点导入」基础上增加了运维管理：
管理员可以在 Telegram 里用指令或自然语言（AI）查看状态、刷新订阅、添加
订阅/节点、清理失效内容。通知与运维共用同一个 Bot 配置，消息路由分开，
旧的 TG 推送通知（到期/流量/节点变化/设置更新）不受影响。

## 1. 创建 Bot（BotFather）

1. 在 Telegram 打开 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，
   按提示设置名称与用户名，拿到 **Bot Token**。
2. 给你的 Bot 发一条消息（否则 Bot 无法主动给你发消息）。
3. 获取自己的 **Chat ID**：给 [@userinfobot](https://t.me/userinfobot) 发消息，
   或调用 `https://api.telegram.org/bot<Token>/getUpdates` 看 `message.chat.id`。
   私聊时 Chat ID 等于你的用户 ID。

## 2. 配置与设置 Webhook

在 MiSub 设置页的 Telegram 区域填写（字段名见第 6 节）：

- **Bot Token**：通知 `BotToken` 与推送 `telegram_push_config.bot_token`
  任一即可，两者共用同一 Bot；都填时推送 token 优先。
- **Chat ID**（`ChatID`）：通知接收人，同时是运维白名单的默认回落。
- **Webhook Secret**（`telegram_push_config.webhook_secret`）：自己生成一串
  随机字符串，Telegram 回调时会在 `X-Telegram-Bot-Api-Secret-Token` 头带上，
  服务端做常量时间校验；未配置或校验失败的回调会被拒绝。
- **管理员白名单**（`telegramAdminChatIds`）：见第 3 节。

设置 Webhook 有两种方式：

- 设置页一键设置：调用 `POST /api/telegram/ops/set-webhook`（需管理员登录），
  后端用已配置的 Bot Token + Webhook Secret 调用 Telegram `setWebhook`，
  默认 URL 为当前域名 + `/api/telegram/webhook`，也可传 `{ "url": "https://..." }`。
- 手动调用：
  `https://api.telegram.org/bot<Token>/setWebhook?url=https://你的域名/api/telegram/webhook&secret_token=<Webhook Secret>`

查看当前状态：`GET /api/telegram/ops/status`（需管理员登录），返回 Bot 是否
配置、白名单、AI 是否启用（不回 key）、当前 webhook URL（`getWebhookInfo`）。

## 3. 管理员白名单（安全）

- 只响应白名单 Chat ID 的消息与按钮回调；**非白名单一律忽略不回**
  （webhook 仍返回 200，避免 Telegram 重试风暴，也避免暴露 Bot 用途）。
- 白名单来源：`settings.telegramAdminChatIds`（数字 Chat ID 数组，最多 20 个）。
  为空时回落到通知 `ChatID` 与旧 `telegram_push_config.allowed_user_ids`，
  存量用户升级后私聊仍可用；建议显式填写 `telegramAdminChatIds`。
- 群聊里仅群 Chat ID 在白名单内不够，操作者本人 ID 还须在白名单或旧
  `allowed_user_ids` 内，防止群成员冒用运维功能。
- **写操作二次确认**：新增、删除、停用/启用、清理、刷新，以及旧写命令
  （`/delete`、`/disable`、`/bind`、直贴链接导入、文件导入、删除/切换按钮等）
  都会先发 inline keyboard「✅ 确认执行 / ❌ 取消」，确认后才执行。
  确认令牌 5 分钟有效、一次性（防重放）、绑定 chat 与操作者（防伪造回调）。
- 所有运维操作记审计日志（现有日志系统），日志脱敏：不记 Bot Token、
  订阅/节点链接全文、AI key。

## 4. 指令表

| 指令                   | 说明                                                             | 写操作     |
| ---------------------- | ---------------------------------------------------------------- | ---------- |
| `/status`              | 状态概览：订阅/节点/订阅组数、最近刷新、待处理（临期/失败/停用） | 否         |
| `/subs [页]`           | 订阅源列表：节点数、流量、到期                                   | 否         |
| `/nodes [页]`          | 手动节点列表                                                     | 否         |
| `/profiles [页]`       | 订阅组列表                                                       | 否         |
| `/check [名称/序号]`   | 测活/失效检查（不修改数据）                                      | 否         |
| `/refresh [名称/序号]` | 刷新订阅（留空刷新全部）                                         | 是，需确认 |
| `/add <链接>`          | 添加订阅或节点，自动识别（可多行多个）                           | 是，需确认 |
| `/help`                | 运维 + 旧命令帮助                                                | 否         |

旧命令继续可用：`/list`、`/stats`、`/search`、`/info`、`/copy`、`/sub`、
`/menu`、`/groups` 等只读命令直接执行；`/delete`、`/enable`、`/disable`、
`/rename`、`/sort`、`/dup`、`/bind`、`/unbind`、`/import`、`/grename`
与直贴链接/文件导入走二次确认。长列表自动分页/截断，不超 Telegram
4096 字符限制；订阅链接只发给白名单管理员本人。

## 5. AI 运维（自然语言）

配置后可直接发自然语言，例如「哪个订阅快到期」「把这个链接加进去
https://…」「清理失效节点」「刷新机场A」。

### 配置方式（二选一，环境变量优先）

- 环境变量（推荐，key 不进 settings）：`AI_OPS_BASE_URL`、`AI_OPS_API_KEY`、
  `AI_OPS_MODEL`。三者任一设置即视为启用，须三者齐全才可用。
- 设置页：`settings.aiOps = { enabled, baseUrl, apiKey, model }`。
  `apiKey` 只存服务端：`GET /api/settings` 回前端时置空并附 `hasApiKey`；
  保存时 `apiKey` 置空表示不修改（沿用 WebDAV 密码模式）。

接口需为 OpenAI 兼容的 `POST {baseUrl}/chat/completions`
（`baseUrl` 填到 `/v1` 即可，如 `https://api.openai.com/v1`）。
优先使用 function/tool calling；接口不支持 tools 时自动回落 JSON 意图解析。

### 安全与隐私

- **消息会发送到你配置的 AI 接口**，请只配置你信任的服务商。
- 发给 AI 的上下文脱敏：只有订阅名称、流量、到期、节点数等元数据，
  不含订阅/节点链接全文、Bot Token、密码、AI key。你消息里的链接在
  发送前替换为 `{{LINK_1}}` 占位符，工具执行时在本地还原，
  AI 看不到也无法编造链接。
- AI 只做意图解析与工具编排：只读工具直接执行，写工具（添加/刷新/删除/
  停用/清理）走与指令层相同的二次确认，AI 不能绕过确认删改数据。
- 系统提示限定运维范围，无关请求会被拒绝；AI 超时/报错时降级提示改用指令。
- 未配置 AI 时指令层照常可用，非指令消息会提示可配置 AI。

## 6. 设置页对接字段与接口

settings 新增字段（旧字段 `BotToken` / `ChatID` / `telegram_push_config`
不变）：

```jsonc
{
    "telegramAdminChatIds": ["111111111"], // 管理员 Chat ID 数组，可空（回落 ChatID/旧白名单）
    "telegramOps": {
        // 运维开关，缺失按此默认值
        "enabled": true, // 关=忽略全部运维消息/回调（通知不受影响）
        "allowCommands": true, // 关=禁用指令与自然语言运维（直贴导入仍可）
        "allowImport": true, // 关=禁用 /add、/import、直贴/文件导入、AI 添加
        "notifyOnChange": false, // 开=确认执行的变更推送到通知 ChatID（与操作 chat 不同时）
    },
    "aiOps": {
        "enabled": false,
        "baseUrl": "https://api.openai.com/v1",
        "apiKey": "", // 回前端恒为空；保存置空=不修改
        "hasApiKey": true, // 服务端派生，只读，保存时忽略
        "model": "gpt-4o-mini",
    },
}
```

接口（均需管理员登录；POST 由全局 CSRF Origin 中间件校验）：

| 接口                                 | 说明                                  | 返回                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/telegram/ops/status`       | 运维状态                              | `{ success, data: { botConfigured, webhookSecretConfigured, adminChatIds, adminChatIdsSource: "settings"\|"fallback", notificationChatId, ai: { enabled, configured, baseUrl, model, hasApiKey, source: "env"\|"settings" }, webhook: { url, pendingUpdateCount, lastErrorMessage, lastErrorDate } \| null, webhookError } }` |
| `POST /api/telegram/ops/set-webhook` | 一键设置 webhook，body 可选 `{ url }` | `{ success, message, data: { webhookUrl, ...同上状态 } }`；未配 Bot Token/Secret 返回 400                                                                                                                                                                                                                                     |
| `POST /api/telegram/webhook`         | Telegram 回调（公开，secret 校验）    | 非白名单静默 200                                                                                                                                                                                                                                                                                                              |

注意：`ai.source === "env"` 时 `baseUrl`/`model` 回空（环境变量配置不回显），
设置页应提示「已通过环境变量配置」并禁用编辑。

## 7. 兼容说明

- 旧 TG 推送通知（`BotToken` + `ChatID`）逻辑未改动，继续发送到期、流量、
  节点变化、Cron 摘要与设置更新通知。
- 旧推送 Bot 配置（`telegram_push_config`）继续有效：`bot_token` 未填时
  回落通知 `BotToken`，`allowed_user_ids` 作为白名单回落的一部分。
- 行为变化：非白名单消息由「回复无权限」改为静默忽略；旧写命令与直贴
  导入新增二次确认；`allow_all_users` 不再放行非管理员（运维安全要求）。
- 备份导出不含 AI key 与 TG 凭据；恢复默认不覆盖 `telegramAdminChatIds`、
  `aiOps`、`telegram_push_config`（与 Token 类字段同级保护）。

## 8. TG 内管理 AI 配置（/ai）

仅管理员白名单可用，写操作走 inline 二次确认，审计脱敏（Key/敏感头不进日志）。

| 指令 | 说明 |
| --- | --- |
| `/ai` | 查看当前配置：启用状态、Base URL、模型、Key 掩码（末 4 位）、自定义请求头（敏感值掩码） |
| `/ai set base <URL>` | 修改 Base URL（需确认） |
| `/ai set key <Key>` | 修改 API Key（需确认；确认后请删除发送 Key 的原消息） |
| `/ai set model <名称>` | 修改模型（需确认；也可自然语言「把模型换成 xxx」） |
| `/ai set enabled on\|off` | 启用/停用 AI 运维（需确认） |
| `/ai header set <名称> <值>` | 增改自定义请求头，如 `User-Agent`、`X-xxx`（需确认） |
| `/ai header del <名称>` | 删除请求头（需确认） |
| `/ai test` | 测试连接（调 `/v1/models`，报告当前模型是否可用） |
| `/ai models` | 列出可用模型 |

配置存 `settings.aiOps`（含 `headers` 对象，旧数据无此字段时自动补空对象）。
`Authorization` / `Content-Type` 等系统头不能自定义，AI 请求时自定义头与系统头合并发送。
环境变量 `AI_OPS_BASE_URL` / `AI_OPS_API_KEY` / `AI_OPS_MODEL` / `AI_OPS_HEADERS`（JSON 对象）
优先：环境变量配置时 TG 内拒绝修改并提示去平台改。设置页 AI 配置同步提供请求头编辑。
