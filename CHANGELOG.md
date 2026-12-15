# Changelog

## 未发布（基于 v2.8.0 的全项目重构）

部署形态不变：Cloudflare Pages Functions + KV（`MISUB_KV`）和/或 D1（`MISUB_DB`）。
不提供 Docker/SQLite。数据与凭据兼容红线、升级与回滚步骤见 `docs/MIGRATION.md`；
旧功能新落点见 `docs/FEATURE-MAP.md`；Telegram AI 运维见 `docs/TELEGRAM-OPS.md`。

### 界面重构

- 最后一轮打磨整合（2026-12-15）：Emil 动效校准（`--ease-out`
  cubic-bezier(0.23,1,0.32,1)、`--ease-in-out` (0.77,0,0.175,1)、新增
  `--ease-drawer` (0.32,0.72,0,1) 用于抽屉；时长 140/200/280ms，UI<300ms；
  按钮 `:active` scale(0.97)；hover 位移动效限 fine pointer；`transition: all`
  全部改为明写属性；进场 scale ≥0.95；命令面板高频键盘触发去动画；
  reduced-motion 保留 opacity/颜色、去位移，背景动画静止）。
- Impeccable 精修：明色 `--text-3` 加深至 #61616e（各表面 ≥4.77:1）、h1
  display 字距 -0.03em、内容卡高程只声明一次、选区/caret/滚动条主题化；
  评审记录见 `docs/IMPECCABLE-REVIEW.md`。
- LiquidGlass-Vue 试点：`@thegw/liquidglass-vue@0.5.3`（MIT，© TuDouPn /
  上游 © Bilal Abdullah Gürşen）经 `LiveGlassCard` 懒加载包装用于登录面板与
  公开页 Hero，同屏至多 1 个 WebGL 表面，移动端/reduced-motion/无 WebGL2
  走现有玻璃 fallback；chunk 独立懒加载不进首屏（见
  `docs/LIQUIDGLASS-EVALUATION.md`）。
- Motion（motion-v 2.14.1）与遮罩标题：品牌启动画面（≤1s、点击/按键跳过、
  每会话一次、reduced-motion 直接进入、不阻塞首屏，懒加载分包）；公开页
  Hero 与概览标题逐词/逐字遮罩揭示（借鉴 ReactBits Masked Heading 手法，
  自有 Vue+CSS 实现）；概览指标/面板与侧栏导航非均匀错峰入场；页面切换
  入场 200ms/退出 140ms。
- 流体玻璃流量卡：概览剩余流量与订阅源 inspector 流量/到期改
  `FluidTrafficCard`（液面=剩余比例，中性 A/B/C 色、左浅右深色团、噪点+
  边缘高光+内容 scrim，数字 AA）；手法借鉴 fluidglass-ui（Apache-2.0，
  未复制代码，见 `docs/FLUIDGLASS.md`）；与 LiquidGlass 合计同屏 WebGL
  ≤2，移动端/reduced-motion/无 WebGL 静态填充，列表行静态迷你条。
- 公开页参考站落地：Hero 黑白编辑层级（单主动作 pill + ghost）、结尾 CTA
  玻璃卡（与 Hero 同一主动作）、页脚发丝线+等宽版本行+超大低对比字标
  水印；背景光晕标签隐藏时暂停（纯 CSS，与 DPR 无关），无粒子无紫色。

- 新 Logo：石墨底白色 M 折线（折点为节点），SVG 源文件 `src/assets/logo.svg`，
  替换侧栏/公开页与 favicon（登录页不放品牌图标，伪装不暴露站点特征）/apple-touch-icon，告别紫渐变。
- 背景动态动画：低饱和光晕慢速漂移（只动 transform/opacity），设置「基础」可开关
  （`settings.backgroundAnimation`，默认开）；纯色预设、移动端降幅、
  `prefers-reduced-motion` 时静止；玻璃层实时透出流动背景。
- 现有玻璃材质强化：借鉴 LiquidGlass-Vue 动态采样/色散思路，边缘增加极淡冷色
  色散内描边，高对比度下关闭（该包的评估与后续局部试点见上条及
  `docs/LIQUIDGLASS-EVALUATION.md`）。
- Clash/Mihomo 输出增强（`settings.clashEnhance`，默认关，关闭时旧链接输出逐字节
  不变）：分流组逐个启用/禁用、DNS 预设（DoH 严格/精简）、链式代理组配置
  （入口/落地按名匹配、dialer-proxy）、监听端口、自定义规则前置/后置；
  设置入口在「转换与输出」。互补分析与许可证边界见 `docs/SUBBOOST-ANALYSIS.md`。

- 双布局收敛为单一外壳，legacy 三栏退役；桌面左侧玻璃侧栏、移动底部标签栏（5 项）、
  顶部工具栏（命令面板 Cmd/Ctrl+K、保存状态、主题三态、语言、退出）。
- 新信息架构：概览 `/overview`（指标卡、待处理事项、快捷操作与常用组一键复制）、
  订阅源 `/sources`（机场订阅/手动节点分段切换、主从列表+inspector、搜索筛选、
  多选批量工具栏）、订阅组 `/profiles`（编辑抽屉分步：基本信息→选择来源→处理规则→
  输出，保存直达链接复制）、处理规则 `/rules`（全局操作符管线+测试运行预览）、
  数据 `/data`（备份导入导出、WebDAV、日志、存储与迁移）、设置子路由
  `/settings/:section`（基础/安全/转换与输出/通知/定时任务/公开页/AI/高级，可深链）。
- 旧地址重定向：`/dashboard`→`/overview`、`/dashboard/groups`→`/sources?tab=subscriptions`、
  `/dashboard/nodes`→`/sources?tab=nodes`、`/dashboard/subscriptions`→`/profiles`、
  `/dashboard/settings`→`/settings/basic`（保留 query 与 `?focus=` 定位）。
  `/`、`/explore`、自定义登录路径、`/login`（未设自定义路径时）与伪装行为不变。
- 添加订阅/节点流程统一：概览/订阅源/命令面板共用「添加来源」抽屉，粘贴即智能识别
  （订阅/节点/无效分组预览、逐项勾选、重复标记、文件导入），确认后写入并自动拉取，
  逐项汇报节点数/流量/到期，失败说明原因与下一步；高级选项（分组/备注/UA/排除/
  拉取代理）默认折叠。原 3 个批量导入入口与节点导入弹窗合并为此一处。
- 保存语义收敛为二：数据与设置统一「脏标记+浮动保存条（保存/放弃）」；
  即时操作（改密、TG 测试/webhook、WebDAV 测试）在界面标注立即生效。
- 设计系统：黑白灰简洁色（品牌紫 `#7170ff` 退役，存量 indigo/violet/purple 类映射到
  石墨蓝灰），Liquid Glass 只用于功能层（侧栏/顶栏/底栏/抽屉/弹窗/菜单/命令面板/
  浮动条），内容层实底保证高密度可读；材质 token 三档、明暗各一套，背景预设 4 套；
  图标统一 Lucide 线性图标，不再用 emoji 当图标；去掉 Google Fonts 外链。
- 无障碍降级：`prefers-reduced-transparency` 近不透明实色、`prefers-contrast` 加强边框
  关折射高光、`prefers-reduced-motion` 关形变；触控目标 ≥44px、focus-visible 外环、
  抽屉/命令面板 Esc 关闭与焦点管理。
- 节点排序选择器（订阅源节点 tab）：手动拖拽/名称/协议/地区国家/延迟/添加时间/
  启用状态，升降序切换，选择存本地偏好；只影响展示顺序、不改变订阅输出顺序
  （输出顺序由处理规则的排序算子决定），自动排序时拖拽禁用；地区识别不了与
  未测速节点排最后。新添加节点记录可选 `createdAt`（旧数据缺失排最后，旧版忽略）。
- 公开页重做：站点名+主题/语言、订阅组列表可搜索、每项复制/二维码/客户端格式切换/
  一键导入（移动端优先当前设备客户端）、FAQ 三步引导、空状态；自定义 HTML 公开页
  功能保留（兼容存量），默认版式换新。登录页改为单一玻璃面板。

### Telegram AI 运维（新增）

- 原 TG 推送通知不变；新增运维管理并入设置>通知的 TG 区块：管理员 Chat ID 白名单、
  运维开关、webhook 一键设置与状态查看。
- 指令：`/status`、`/subs`、`/nodes`、`/profiles`、`/check`、`/refresh`、`/add`、`/help`；
  旧命令继续可用。写操作（新增/删除/启停/清理/刷新及旧写命令、直贴/文件导入）
  一律 inline keyboard 二次确认（令牌 5 分钟、一次性、绑定 chat 与操作者）。
- AI 自然语言运维：OpenAI 兼容接口，配置为独立设置项 设置>AI（或环境变量
  `AI_OPS_BASE_URL`/`AI_OPS_API_KEY`/`AI_OPS_MODEL`，环境变量优先）。
  发给 AI 的上下文脱敏（链接占位符替换），AI 写操作同样走二次确认，不能绕过。
  消息会发送到你配置的 AI 接口，请只配置可信服务商。

### 安全修复

- 管理员密码：明文存储改为 PBKDF2-SHA256 哈希（100k 迭代，Workers CPU 上限与离线
  防护的平衡点，记录内保存迭代次数便于将来调高），旧明文登录后惰性迁移
  （先备份旧值供回滚、写哈希读回确认、成功后删明文）；改密强制验旧密码、
  新密码至少 8 位，改后吊销全部旧会话、当前浏览器自动换发新会话。
- 登录限速与锁定：同 IP 15 分钟内连续失败 5 次起锁定（60 秒起翻倍，上限 15 分钟），
  失败递增延迟，成功清零，锁定返回 429 + `Retry-After`；计数不存 IP 明文。
- 会话：新增 session version 吊销（改密/注销所有设备立即失效全部令牌）、
  90 天绝对上限；旧格式令牌过渡期可校验，最多重新登录一次。
- GitHub OAuth 登录（可选）：`GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`/
  `GITHUB_ALLOWED_USERS` 三者齐全才启用，白名单必填，state 签名 cookie 防 CSRF，
  失败统一跳登录页不泄露细节。
- 公开接口：查 `enablePublicPage`（关闭公开页时不返回分组、预览 404），
  不再下发裸 `profileToken`，只返回明确公开字段与服务端拼好的订阅链接；
  公开预览与留言板提交新增限速。
- 默认 token（`auto`/`profiles`）不自动轮换（不断已分发链接），后台横幅强提示，
  安全设置可一键生成高熵 token 填入待保存；默认密码 `admin` 登录强提示、不锁死。
- SSRF：上游订阅拉取统一强校验出口（内网/回环/链路本地/云元数据拦截、重定向逐跳
  复检、超时与 20MB 响应上限）。自建内网订阅源会被默认拦截，可在安全设置打开
  `allowPrivateSubscriptionUrls` 白名单开关（默认关，云元数据地址仍永远拦截）。
- 备份导入：先校验结构与大小（上限 10MB）、导入前自动快照；token 类字段默认不覆盖
  现值（显式勾选 `overwriteTokens` 才覆盖），防恶意/他人备份接管链接与外部 API；
  导出不含 AI key 与 TG 凭据。
- 常量时间比较覆盖密码/token/外部 API/cron secret；cron secret 推荐走
  `Authorization: Bearer`（旧 `?secret=` 仍兼容，会进日志建议迁移）；
  `CORS_ORIGINS` 通配 `*` 不再接受；安全头补 HSTS（CSP 仍含 `unsafe-inline`，
  兼容内联脚本/样式，见已知取舍）；日志脱敏覆盖上游 URL 与 token。

### 兼容保证

- 所有旧 KV key、D1 表名/字段、环境变量名、绑定名（`MISUB_KV`/`MISUB_DB`）保留，只新增。
- 旧密码三来源全部可登录：`ADMIN_PASSWORD` 环境变量、默认 `admin`、设置里改过的旧明文。
- 已分发的订阅/分组链接不变：`/{mytoken}`、`/sub/{mytoken}`、
  `/{profileToken}/{customId|linkId}`、`/sub/{profileToken}/{id}` 及 `target` 等参数照常。
- 旧版备份文件可导入；`settings` 新增字段（`schemaVersion`、
  `allowPrivateSubscriptionUrls`、TG/AI 配置等）旧版代码直接忽略。
- 回滚：切回旧版部署即可；唯一注意密码哈希迁移后明文已删时，旧版需先把备份 key
  里的旧值写回（步骤见 `docs/MIGRATION.md`「回滚」）。

### 行为变化（升级前请确认）

- 非白名单 Telegram 消息由「回复无权限」改为静默忽略不回；`allow_all_users`
  不再放行非管理员；旧 TG 写命令与直贴导入新增二次确认。
- 改密规则：强制验旧密码、新密码至少 8 位；设了 `ADMIN_PASSWORD` 环境变量时
  设置页改密会被拒绝并提示去平台改变量。改密后其它设备需重新登录。
- 公开接口不再下发裸 `profileToken`（改下发服务端拼好的 `subscriptionUrl`/`links.*`）；
  依赖旧接口字段的第三方/自定义公开页需适配；旧订阅链接本身不受影响。
- 关闭公开页后 `/api/public/profiles` 不再返回分组、`/api/public/preview` 返回 404。
- 备份导入默认不覆盖 token 类字段；恢复他人备份后链接/token 保持现值，
  需要覆盖时在数据页导入预览里显式勾选。
- 内网订阅源默认被 SSRF 校验拦截，需手动打开白名单开关（默认关）。
- legacy 三栏布局退役，旧 `/dashboard/*` 地址重定向到新页面。
- `CORS_ORIGINS=*` 不再接受，需填确切源。

### 部署前用户要做的事

1. 备份现状（后台导出备份，或记下当前密码来源与 token）。
2. 部署新版代码，绑定（`MISUB_KV`/`MISUB_DB`）与既有环境变量保持不变；
   用原密码登录一次，旧明文密码自动升级为哈希。
3. 按后台强提示：改掉默认 `admin` 密码（设置>安全，验旧+≥8 位）；
   把默认 token（`auto`/`profiles`）在安全设置生成高熵值替换
   （换 token 会改变订阅链接，需同步更新客户端；不换旧链接继续可用但可被猜中）。
4. 需要 GitHub 登录：GitHub 建 OAuth App，Authorization callback URL 填
   `https://<你的域名>/api/auth/github/callback`，把 `GITHUB_CLIENT_ID`、
   `GITHUB_CLIENT_SECRET`、`GITHUB_ALLOWED_USERS`（用户名或数字 id，逗号分隔）
   填到 Cloudflare Pages 环境变量后重新部署。
5. 公开页：若此前启用了自定义公开页，先关掉自定义页看一遍新版默认公开页，
   确认无误再决定是否继续用自定义 HTML（功能保留、兼容存量）。
6. Telegram 运维（可选）：在设置>通知 TG 区块填 Bot Token、Chat ID、
   Webhook Secret 与管理员白名单，点一键设置 webhook（或手动 `setWebhook`
   指向 `https://<你的域名>/api/telegram/webhook` 并带 `secret_token`）。
7. AI 运维（可选）：设置>AI 填 OpenAI 兼容 `baseUrl`（到 `/v1`）、`model`、API key，
   或用环境变量 `AI_OPS_BASE_URL`/`AI_OPS_API_KEY`/`AI_OPS_MODEL`（推荐，key 不进设置）。
8. 自建内网订阅源被拦截时，在设置>安全打开内网白名单开关（默认关，确认风险后再开）。

### 已知取舍

- PBKDF2 迭代 100k：Workers CPU 上限约束下的平衡点，低于 OWASP 600k 建议；
  记录内保存迭代次数，后续可调高并在登录时惰性升级。
- CSP 仍含 `script-src/style-src 'unsafe-inline'`：兼容内联主题预置脚本与存量内联样式；
  其余指令已收紧（`default-src 'self'`、frame-ancestors 等），去掉 unsafe-inline 需
  另做 nonce/hash 改造。
- Workers 无 DNS 解析 API，SSRF 无法在请求前校验域名解析结果；已用 IP 字面量全段
  拦截、内网域名后缀/单标签主机名拦截、重定向逐跳复检尽力而为。
- `npm audit` 本轮未跑通（环境 registry 返回 403），依赖为静态判断：
  运行时仅 7 个且版本较新；部署前建议在可达 registry 的环境补跑一次。
