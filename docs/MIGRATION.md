# MiSub 升级与数据兼容说明（安全地基版）

本文档说明从 v2.8.0 升级到本版本时的数据兼容、凭据迁移、回滚方式与新增配置。
部署形态不变：Cloudflare Pages Functions + KV（`MISUB_KV`）和/或 D1（`MISUB_DB`）。
不提供 Docker/SQLite 运行时。

## 兼容红线（升级不丢数据、不断链）

- 所有旧 KV key、D1 表名/字段、环境变量名、绑定名（`MISUB_KV` / `MISUB_DB`）保留，只新增。
- 旧密码三来源全部可登录：`ADMIN_PASSWORD` 环境变量、默认 `admin`、设置里改过的旧明文密码。
- 已分发的订阅/分组链接不变：`/{mytoken}`、`/sub/{mytoken}`、`/{profileToken}/{customId|linkId}`、
  `/sub/{profileToken}/{id}` 及 `target` 等查询参数照常工作。默认 token（`auto` / `profiles`）
  不自动轮换，只在后台强提示修改，避免断掉已分发链接。
- 旧版登录 Cookie 过渡期可校验（见「会话」），最多重新登录一次。
- 旧版备份文件可导入（见「备份导入」）。
- `settings` 新增字段 `schemaVersion`（缺失视为 0，读取时懒迁移到 1，写回失败不阻断读取）、
  `allowPrivateSubscriptionUrls`（默认 `false`）。订阅/分组对象新增可选 `schemaVersion`。
  旧版代码读到新字段直接忽略。

## 管理员密码：惰性哈希迁移

优先级：`ADMIN_PASSWORD` 环境变量 > 密码哈希 > 旧明文 > 默认 `admin`。

- 新增存储 key `SYSTEM_ADMIN_PASSWORD_HASH`：JSON 记录
  `{hashAlgo:'pbkdf2-sha256', iterations:100000, salt, hash, schemaVersion:1, updatedAt}`。
  迭代次数取 100k 是 Workers CPU 上限与离线防护的平衡点，记录里保存迭代次数便于将来调高。
- 旧明文（`SYSTEM_ADMIN_PASSWORD`）校验通过后自动升级：先把明文备份到
  `SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP`（JSON `{value, backedUpAt, schemaVersion}`，供回滚），
  再写哈希并读回确认，成功后删除明文。任一步失败不影响本次登录，下次登录重试。
- 环境变量为准：设了 `ADMIN_PASSWORD` 时不写哈希，设置页改密会明确拒绝并提示去平台改变量。
- 默认 `admin` 仍可登录，登录响应带 `securityWarning` 强提示，不拒绝、不锁死。
- 改密码（`POST /api/settings/password`，请求体 `{currentPassword, newPassword}`）：
  强制验旧密码、新密码至少 8 位；成功后写哈希、删明文与备份、吊销全部旧会话，
  当前浏览器自动换发新会话 Cookie，其它设备需重新登录。
- 纯 D1 部署：密码哈希、会话密钥、session version 落 D1 `settings` 表同名 key；
  读取 KV 优先、D1 兜底。KV→D1 迁移工具已补搬这些系统 key（旧版遗漏），
  迁移后解绑 KV 不再密码回落 `admin` / 全员掉线。迁移不自动删 KV 旧值。

## 会话

- 新增 `SYSTEM_SESSION_VERSION`。新令牌格式 `{version}.{issuedAtMs}.{originalIssuedAtMs}.{hmac}`，
  Cookie 仍为 `auth_session`（HttpOnly、https 时 Secure、SameSite=Lax、30 天闲置超时、7 天滑动续期），
  新增 90 天绝对上限（距最初登录超过 90 天必须重登）。
- 旧格式令牌 `{ts}.{hmac}` 过渡期可校验；一旦改密或注销所有设备（version +1），旧格式令牌一并失效。
- 注销所有设备：`POST /api/auth/logout-all`（需登录），全部已有令牌立即失效。
- 登录限速：同 IP 15 分钟内连续失败 5 次起锁定（60 秒起翻倍，上限 15 分钟），
  失败有递增延迟，成功清零；锁定返回 429 + `Retry-After`。计数存 KV/D1 新 key
  `SYSTEM_LOGIN_RATE:{ip哈希}`，不存 IP 明文。

## GitHub OAuth 登录（可选，默认未启用）

三个环境变量缺一不可，缺任一则 OAuth 不可用（防止任何 GitHub 账号登入）：

| 变量                   | 说明                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| `GITHUB_CLIENT_ID`     | GitHub OAuth App 的 Client ID                                               |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth App 的 Client Secret（只放平台环境变量，不要写进代码/设置）    |
| `GITHUB_ALLOWED_USERS` | 允许登录的 GitHub 用户名或数字 id，逗号分隔，如 `alice,12345`（必填白名单） |

配置步骤：

1. GitHub → Settings → Developer settings → OAuth Apps → New OAuth App。
2. Homepage URL 填你的 MiSub 地址；**Authorization callback URL 填
   `https://<你的域名>/api/auth/github/callback`**。
3. 把 Client ID / Secret / 白名单填到 Cloudflare Pages 项目的环境变量，重新部署。

接口：

- `GET /api/auth/providers`：公开只读，返回 `{providers:{password:true, github:bool}}`，
  前端据此决定是否显示 GitHub 登录按钮；不泄露 secret 与白名单。
- `GET /api/auth/github`：跳转 GitHub 授权（state 签名 cookie 防 CSRF，10 分钟有效）。
  未配置时返回 503 `oauth_not_configured`。
- `GET /api/auth/github/callback`：换 token、拉 `/user` 校验白名单，
  成功签发与密码登录相同的会话 Cookie 并跳 `/dashboard`；
  失败统一跳登录页 `?error=oauth_failed`，不泄露失败细节。

## SSRF 与内网订阅源

上游订阅拉取统一走强校验出口：只允许 http/https，拦截内网/回环/链路本地/云元数据地址
（含重定向逐跳复检），单次超时、重定向次数上限、响应体大小上限（20MB）。

- 自建内网订阅源（如局域网 NAS 上的订阅）会被默认拦截。确需放行时在设置里打开
  `allowPrivateSubscriptionUrls`（默认关）。打开后内网地址放行，但云元数据地址
  （169.254.169.254 等）仍永远拦截。
- Workers 运行时没有 DNS 解析 API，无法在请求前校验域名解析结果；已用 IP 字面量全段拦截、
  内网域名后缀/单标签主机名拦截、重定向复检尽力而为，解析到内网的公网域名靠边缘不可达兜底。

## 公开接口

- `/api/public/profiles`、`/api/public/preview` 现在查 `enablePublicPage`：
  关闭公开页时不返回分组、预览 404。
- 公开接口只返回明确公开字段，不再下发裸 `profileToken`，也不返回 mytoken/上游地址/备注/密码。
  公开页需要的订阅链接由服务端拼好下发：每组含 `subscriptionUrl` 与
  `links.{default,clash,singbox,surge,loon,quanx,egern,base64,v2ray,shadowrocket}`，
  仅对 `isPublic && enabled` 分组下发。自定义公开页内容下发保持兼容。
- 公开预览（20 次/分钟/IP）与留言板提交（5 次/10 分钟/IP）新增限速。

## 备份导入

- 导入先校验结构与大小（上限 10MB）、识别版本（高于当前支持版本拒绝，旧格式兼容），
  导入前自动快照保留（`misub_restore_snapshot_latest`）。
- settings 里的 token 类字段（`mytoken`、`profileToken`、`cronSecret`、`externalApi`、
  `customLoginPath`、`disguise`、`allowPrivateSubscriptionUrls`、`BotToken`、`ChatID`）
  默认**不覆盖**现值，防恶意/他人备份接管链接与外部 API；
  恢复请求显式传 `overwriteTokens: true`（前端勾选）才覆盖。WebDAV 配置始终保留现值。
- 导出格式不变，旧版可忽略新增字段。

## 安全状态接口（供前端强提示）

- `GET /api/security/status`（需登录）：`{defaultPassword, passwordSource,
hasLegacyPasswordBackup, defaultTokens:{mytokenIsDefault, profileTokenIsDefault, hasDefaultToken},
hasDefaultToken, allowPrivateSubscriptionUrls, githubOAuthEnabled}`，只回布尔与来源枚举。
- `/api/data` 的 `config.securityStatus`、`/api/settings` 的 `securityStatus` 同口径下发
  （服务端派生字段，保存设置时不会写回 settings）。

## 环境变量清单

既有（不变）：`ADMIN_PASSWORD`、`COOKIE_SECRET`、`CORS_ORIGINS`（逗号分隔确切源，
通配 `*` 不再接受）、`MISUB_PUBLIC_URL`、`MISUB_CALLBACK_URL`、`ENABLE_CRON`、`CRON_TYPE`、
`ENABLE_AUTH_DIAGNOSTICS`（默认关）、`CALLBACK_TOKEN_SECRET`、Telegram 系列
（`TELEGRAM_BOT_TOKEN` 等）、构建期 `VITE_ERROR_REPORT_URL`（未设不上报，默认关保持）。
绑定：`MISUB_KV`、`MISUB_DB`、`ASSETS`。

新增：`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`、`GITHUB_ALLOWED_USERS`（见上）。

说明：不存在 `CRON_SECRET` 环境变量；`/cron` 校验的是 settings 里的 `cronSecret`，
支持 `Authorization: Bearer <secret>`（推荐）与旧链接的 `?secret=`（会进日志，建议迁移），
均做常量时间比较，未配置时统一 401。

## 升级步骤

1. 备份现状（后台导出备份，或记下当前密码来源与 token）。
2. 部署新版代码，绑定与环境变量保持不变。
3. 用原密码登录一次：旧明文密码会在这次登录后自动升级为哈希。
4. 按后台强提示处理：改掉默认 `admin` 密码、把默认 token（`auto`/`profiles`）换成高熵值
   （换 token 会改变订阅链接，需同步更新客户端；不换则旧链接继续可用但可被猜中）。
5. 需要 GitHub 登录再按上文配置 OAuth；需要内网订阅源再打开 `allowPrivateSubscriptionUrls`。

## 回滚

- 切回旧版部署即可：新增 key（哈希、session version、备份）与新字段旧版不读不写、直接忽略，
  订阅/分组/settings 本体结构不变。
- 唯一注意：若已完成密码哈希迁移且明文 key 已删，旧版读不到明文会回落环境变量/`admin`。
  回滚前把 `SYSTEM_ADMIN_PASSWORD_LEGACY_BACKUP` 里的 `value` 写回 `SYSTEM_ADMIN_PASSWORD`
  （KV 或 D1 settings 表）即可恢复旧密码登录。备份 key 请保留至少一个大版本周期，
  改密成功后会自动删除备份（此后回滚需用环境变量或默认密码进后台再改）。
- 会话：回滚后新格式令牌旧版验不过，重新登录一次即可，密码本身不受影响。
- 备份导入的 token 不覆盖、公开接口不下发裸 token 等行为回滚后恢复旧版口径，
  依赖新接口字段（`links`、`securityStatus`、providers）的前端需同步回滚。
