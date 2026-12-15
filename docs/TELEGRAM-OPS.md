# Telegram 运维机器人

MiSub 的 Telegram Bot 除了推送通知与节点导入，还可以在 Telegram 里完成几乎全部
日常运维：订阅源、手动节点、订阅组、规则、设置、节点检测、黑名单、备份、
留言板、日志。入口是 `/menu` 主菜单，也可以直接发指令或说自然语言。

安全口径：

- 只有管理员白名单内的人能操作，非白名单消息一律忽略（只记审计，不回复）。
- 所有写操作（删除、启停、改规则、改设置、导出备份等）都会先发确认按钮，
  点「确认执行」才真正执行；确认 5 分钟有效、一次性、绑定操作者本人。
- 订阅链接、节点链接、Token、Key、服务器地址默认用 Telegram spoiler 打码
  （点开才显示），可在设置里关闭：`/settings toggle telegramOps.spoilerSensitive`。
- 改管理员密码、Token 轮换、恢复出厂不在机器人内操作，只提示去网页端。
- 审计日志不记录链接全文、Token、Key。

## 1. 创建 Bot 与配置

1. 在 Telegram 打开 [@BotFather](https://t.me/BotFather)，`/newbot` 拿到 **Bot Token**。
2. 给你的 Bot 发一条消息（否则 Bot 无法主动给你发消息）。
3. 获取 **Chat ID**：给 [@userinfobot](https://t.me/userinfobot) 发消息，
   私聊时 Chat ID 等于用户 ID。也可以先把 Bot 配好后发 `/whoami` 查看
   （需要先把自己加进白名单或通知 Chat ID）。

在 MiSub 设置页 Telegram 区域填写：

- **Bot Token**：`BotToken` 与 `telegram_push_config.bot_token` 任一即可，
  都填时推送 token 优先。
- **Chat ID**（`ChatID`）：通知接收人，同时是运维白名单的默认回落。
- **管理员白名单**（`telegramAdminChatIds`）：数字 ID 数组。为空时回落到
  `ChatID` + 旧 `allowed_user_ids`。群聊里要求群 Chat ID 与操作者本人
  都在白名单内，避免群成员误操作。
- **Webhook Secret**：不用手填。点设置页一键设置 Webhook（或机器人里
  `/webhook set` 确认后）会自动生成并保存；手动填也可以。
- 运维开关 `telegramOps`：总开关、指令开关、导入开关、变更通知、
  敏感打码（默认开）。

设置 Webhook：设置页一键设置，或机器人里 `/webhook set`（需确认），
或手动调用
`https://api.telegram.org/bot<Token>/setWebhook?url=https://你的域名/api/telegram/webhook&secret_token=<Secret>`。
查看状态：机器人里 `/webhook`、`/version`，或
`GET /api/telegram/ops/status`（需管理员登录，含诊断提示，不回 Secret/Token）。

同步指令菜单（输入框旁的 / 菜单）：`/botcommands` 确认后调用 `setMyCommands`。

## 2. 回复排版口径

- **卡片**只用于结构化内容：菜单、列表、详情、状态、规则、设置等。
  标题行 + 分隔线，键值对齐，次要信息折叠（点开展开）。
- **列表**每项独立成块：名称一行，节点数/流量条/到期等分行，项间空行；
  流量 ≥80% 或到期 ≤7 天显示 ⚠️，已过期 ❌。每页 6 个，
  带上一页/下一页按钮，点编号按钮看详情。
- **简单回复、二次确认、自然语言短答**保持正常文本，不套卡片。
- 长内容自动拆分，不超过 Telegram 单条 4096 字符限制。

## 3. 指令表

序号说明：新指令按类型编号（订阅源、手动节点、订阅组各自从 1 开始，
与对应列表一致）；旧指令（第 4 节）序号是订阅+节点混排。
目标也可以写名称（唯一匹配才执行，多个匹配会提示用序号，不会批量误伤）。

### 菜单与状态

| 指令 | 说明 |
| --- | --- |
| `/start` `/menu` | 主菜单（全部入口按钮） |
| `/help [分类]` | 帮助；分类：menu/subs/nodes/profiles/rules/inspect/settings/data/ai/legacy |
| `/status`（别名 `/stats`） | 状态卡片：数量、流量/到期预警 |
| `/alerts` | 流量/到期/刷新失败预警 |
| `/expiring [天数]` | 多少天内到期（默认 30） |
| `/version` | 版本、存储、Bot/Webhook/白名单/AI 状态 |
| `/whoami` `/ping` | 我的 Chat ID、用户 ID、白名单与 AI 状态 |
| `/webhook [set]` | 查看 Webhook 状态；`set` 重新设置（需确认，Secret 自动生成） |
| `/botcommands` | 同步 BotFather 指令菜单（需确认） |

### 订阅源 / 手动节点 / 订阅组

| 指令 | 说明 |
| --- | --- |
| `/subs [页]` | 订阅源卡片列表（每页 6 个，流量条+到期+预警） |
| `/subs <序号\|名称>` | 详情卡片（链接打码） |
| `/subs refresh [目标]` | 刷新订阅（无目标=全部，需确认） |
| `/subs check [目标]` | 测活（不改数据） |
| `/subs enable\|disable\|delete <目标>` | 启停/删除（需确认） |
| `/subs rename <序号> <新名>` | 重命名（需确认） |
| `/subs add <链接>` | 添加订阅（需确认） |
| `/subs search <词>` | 在订阅源里搜索 |
| `/nodes ...` | 同上，对象为手动节点（check=延迟/IP 检测） |
| `/profiles [页]` | 订阅组卡片列表（全部，含私有） |
| `/profiles <序号\|名称>` `/profile <目标>` | 订阅组详情 |
| `/profiles create <名称>` | 新建订阅组（需确认） |
| `/profiles enable\|disable\|public\|private\|delete <目标>` | 启停/公开性/删除（需确认） |
| `/profiles rename <序号> <新名>` | 重命名（需确认） |
| `/sub [目标] [格式]` | 复制订阅组链接（打码，只发白名单本人）；格式 clash/singbox/surge/loon/quanx/egern/base64/v2ray/shadowrocket |
| `/profiles qr <目标>` | 订阅组链接二维码图片（本地生成，不经第三方） |
| `/detail sub\|node\|profile <目标>` | 详情卡片 |
| `/search <词>` | 跨订阅源/节点/订阅组搜索 |
| `/add <链接...>` | 添加订阅或节点（可多行，需确认） |
| `/refresh [目标]` | 刷新订阅（需确认） |
| `/check [目标]` | 订阅测活 |
| `/cleanup` | 清理重复/过期/失效（需确认） |

直接把订阅/节点链接发给机器人（或发 .txt/.json/.yaml 文件）也会走导入确认；
图片不能导入，会明确提示。文件上限 5MB。

### 检测与黑名单

| 指令 | 说明 |
| --- | --- |
| `/inspect [目标]` | 节点延迟 + 入口 IP 质量检测（最多 12 个） |
| `/inspect ip` / `/inspect latency` | 只测 IP 质量 / 只测延迟 |
| `/inspect summary` | 已有检测结果摘要 |
| `/blacklist [页]` | 黑名单列表（服务器打码） |
| `/blacklist restore <序号\|all>` | 恢复黑名单节点（需确认） |
| `/blacklist add <节点序号\|名称>` | 手动节点加入黑名单（需确认） |

### 规则管理

作用域：`global`（全局默认）、`profile:<序号或名称>`（订阅组）、
`sub:<序号或名称>`（订阅源）。作用域可写在动作前或后，如
`/rules profile:1 add-dedup` 与 `/rules add-dedup profile:1` 等价。

| 指令 | 说明 |
| --- | --- |
| `/rules [作用域]` | 查看操作符链（筛选/重命名/排序/去重/脚本） |
| `/rules toggle [作用域] <序号>` | 启停某条操作符（需确认） |
| `/rules del [作用域] <序号>` | 删除操作符（需确认） |
| `/rules move [作用域] <序号> up\|down` | 调整顺序（需确认） |
| `/rules add-filter [作用域] include\|exclude <正则>` | 加筛选规则（需确认，正则会校验） |
| `/rules add-rename [作用域] <正则> -> <替换>` | 加重命名规则（需确认） |
| `/rules add-sort [作用域]` / `add-dedup` | 加排序/去重操作符（需确认） |
| `/rules level none\|base\|std\|full` | 全局规则档位（需确认） |
| `/rules clash [on\|off]` | Clash 分流组开关列表 / 增强总开关 |
| `/rules group <组名> enable\|disable\|default` | 单个分流组状态（需确认） |
| `/rules custom [prepend\|append]` | 查看 Clash 自定义规则 |
| `/rules custom add prepend\|append <规则行>` | 添加自定义规则（需确认） |
| `/rules custom del prepend\|append <序号>` | 删除自定义规则（需确认） |

### 设置

| 指令 | 说明 |
| --- | --- |
| `/settings` | 设置总览卡片（密钥只显示掩码） |
| `/settings basic\|public\|convert\|notify\|telegram\|ai\|inspect` | 分区查看：基础/公开页/转换/通知/Telegram/AI/节点检测 |
| `/settings set <路径> <值>` | 修改设置（需确认），如 `/settings set FileName 我的订阅` |
| `/settings toggle <路径>` | 布尔开关取反（需确认），如 `/settings toggle telegramOps.spoilerSensitive` |

受保护项不在机器人接入，只提示去网页端：管理员密码、`mytoken`、
`profileToken`、Bot Token、通知 Chat ID、恢复出厂。

### AI 配置与自然语言

| 指令 | 说明 |
| --- | --- |
| `/ai` | AI 配置卡片（Key 掩码、请求头） |
| `/ai set base\|key\|model <值>` | 修改 Base URL / Key / 模型（需确认） |
| `/ai set enabled on\|off` | 启停 AI（需确认） |
| `/ai header set <名称> <值>` / `header del <名称>` | 自定义请求头（需确认） |
| `/ai test` / `/ai models` | 测试连接 / 列模型 |

环境变量 `AI_OPS_BASE_URL` / `AI_OPS_API_KEY` / `AI_OPS_MODEL` 优先于
设置页配置，此时机器人内不可改 AI 配置。Base URL 填到 `/v1` 即可，
OpenAI 兼容接口均可（支持 tools 的走工具调用，不支持的自动回落 JSON 意图）。

自然语言与指令同等能力，写操作同样二次确认。没配置 AI 时常用说法也能
本地识别，例如：「状态」「哪个订阅快到期」「刷新全部」「清理失效节点」
「黑名单」「导出备份」「删除节点 HK-Node」。配置 AI 后理解更完整。
发给 AI 的内容已脱敏：链接换成占位符，Token/Key/服务器凭据不外发；
AI 也不能通过自然语言改密钥类设置。

### 数据：备份 / 留言 / 日志

| 指令 | 说明 |
| --- | --- |
| `/backup` | 导出备份文件（需确认，JSON 文件发送，含订阅/节点链接，注意保管） |
| `/backup full` | 数据 + 脱敏设置 |
| `/backup status` | WebDAV 备份状态（不显示密码） |
| `/guestbook [页\|pending]` | 留言板列表 / 待审核 |
| `/guestbook show\|hide\|delete <序号>` | 显示/隐藏/删除留言（需确认） |
| `/guestbook reply <序号> <内容>` | 回复留言（需确认，自动显示） |
| `/logs [页\|关键词]` | 系统/审计日志 |
| `/logs clear` | 清空日志（需确认） |
| `/history [页]` | 订阅刷新历史（节点增减、黑名单过滤） |

## 4. 旧指令（仍可用）

`/list`（节点/机场选择器）、`/stats`、`/info <序号>`、`/search <词>`、
`/enable`、`/disable`、`/rename <序号> <名>`、`/delete <序号>`、
`/sort name|protocol|time|status`、`/dup`、`/copy <序号>`、`/export [url]`、
`/bind`、`/unbind`、`/groups [node|sub]`、`/grename <旧组> <新组>`、
`/import <链接或 Base64>`。旧指令序号为订阅+节点混排，写操作同样走二次确认。

## 5. 故障排查

机器人没反应时按顺序查：

1. **Webhook 没设或 Secret 不对**：`/webhook` 看状态；未配置 Secret 时
   回调会被拒绝，点一键设置或 `/webhook set` 会自动生成。
2. **不在白名单**：非白名单消息会被静默忽略。确认 `telegramAdminChatIds`
   里有你的数字 ID（或通知 Chat ID 是你）；群聊还要把群 ID 加进去。
3. **运维开关关了**：`/version` 看总开关/指令开关/导入开关。
4. **AI 不回**：`/ai` 看配置，`/ai test` 测连接；报错会带 HTTP 状态，
   常见原因是 Base URL 没填到 `/v1`、模型名不对、Key 失效、缺请求头。
   没配 AI 时先用指令或常用说法。
5. **操作失败**：机器人会明确回复失败原因（不再静默）；`/logs` 看审计与错误。
6. 设置页 `GET /api/telegram/ops/status` 有诊断列表（Bot/Secret/白名单/
   Webhook 最近投递错误），不回任何密钥。
