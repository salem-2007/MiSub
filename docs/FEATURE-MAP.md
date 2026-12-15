# 旧功能 → 新位置对照表

重构后（v2.8.0 之后）旧功能逐项落点。验证方式一栏给出可复现的核对手段：
「截图」指本地 mock 截图自检（`screenshots/`，不入库）；「单测」指 `tests/unit/` 下对应文件；
「代码」指静态核对组件/路由存在且接线。旧三栏（legacy）布局已退役，旧地址全部重定向。

## 路由重定向

| 旧地址 | 新地址 | 验证方式 |
| --- | --- | --- |
| `/dashboard` | `/overview`（保留 query） | 代码 `src/router/index.js`；截图访问旧址落概览 |
| `/dashboard/groups` | `/sources?tab=subscriptions` | 同上 |
| `/dashboard/nodes` | `/sources?tab=nodes` | 同上 |
| `/dashboard/subscriptions` | `/profiles` | 同上 |
| `/dashboard/settings` | `/settings/basic`（`?focus=` 定位保留） | 同上；`dashboard-deeplink` 单测 |
| `/`、`/explore`、自定义登录路径、`/login`（未设自定义路径时） | 行为不变 | 截图登录页/公开页；`Entrance.vue` 代码 |

## 功能对照

| 旧功能 | 旧入口 | 新位置 | 验证方式 |
| --- | --- | --- | --- |
| 机场订阅管理 | `/dashboard/groups`、legacy 左栏 | 订阅源 `/sources?tab=subscriptions` 列表 + inspector 详情 | 截图订阅源；`SourcesView.vue` |
| 手动节点 | `/dashboard/nodes`、legacy 左栏 | 订阅源 `/sources?tab=nodes` 列表 + inspector | 截图订阅源（节点 tab）；`SourcesView.vue` |
| 订阅组 | `/dashboard/subscriptions`、仪表盘头卡、legacy 右栏 | 订阅组 `/profiles` 卡片 + 编辑抽屉分步（基本信息→选择来源→处理规则→输出） | 截图订阅组+编辑抽屉；`MySubscriptionsView.vue`、`ProfileModal.vue` |
| 复制链接/二维码 | 组卡 CopyLinkModal、仪表盘 RightPanel、公开页 | 组卡「复制链接」、抽屉输出步、概览快捷复制、公开页，统一链接块 `ProfileLinks.vue`（自适应链接在前，每客户端一行：格式名+链接+复制+二维码） | 截图概览/订阅组/公开页；`ProfileLinks.vue` |
| 操作符链（全局） | 设置 global、组表单高级区末尾 | 处理规则 `/rules` 竖向管线（拖拽/启停/展开编辑）+ 测试运行预览节点数与样例名；高级设置 `GlobalSettings` 仍保留同一 `defaultOperators` 编辑入口 | 截图处理规则；`RulesView.vue`、operator 单测 |
| 操作符链（组自定义） | 组表单高级区末尾 | 组编辑抽屉「处理规则」步：继承全局/自定义切换，复用同一管线组件 | 截图编辑抽屉；`ProfileModal.vue` |
| 转换器/规则模板 | 组表单、设置 service>TransformCard | 设置>转换与输出 `/settings/transform`（TransformCard 内含 RuleTemplateManager）；组抽屉处理规则步选引擎 | 代码 `SettingsView.vue`；截图设置 |
| 批量导入（3 入口） | 仪表盘、订阅页、节点页导入弹窗 | 统一「添加来源」抽屉（概览/订阅源/命令面板共用）：粘贴即智能识别订阅/节点/无效分组预览、逐项勾选、重复标记、确认写入并自动拉取汇报 | 截图添加抽屉+批量导入预览；`AddSourceSheet.vue`、`source-import` 单测 |
| 节点导入 | 手动节点页导入弹窗 | 并入同一添加抽屉（自动识别类型，含文件导入与服务端解析 base64/YAML） | 同上 |
| 新增单个订阅 | 订阅页表单+保存 | 同一添加抽屉粘贴一条链接即可（名称可改、高级选项折叠：分组/备注/UA/排除/拉取代理） | 截图添加抽屉 |
| 一键导入客户端 | 公开页组卡 | 公开页保留（复制/二维码/客户端格式切换/一键导入，移动端优先当前设备客户端） | 截图公开页；`PublicProfilesView.vue` |
| 备份导入导出 | 设置 system | 数据 `/data`：导出范围可选、导入先校验预览（计数/范围/Token 覆盖勾选，默认不覆盖）、导入前自动快照；高级设置 SystemSettings 仍有导出/导入入口 | 代码 `DataView.vue`；backup 单测 |
| WebDAV 备份 | 设置 system | 数据 `/data` 与设置>高级（同一组件 `WebdavBackupSettings`） | 代码；webdav 单测 |
| TG 推送通知 | 设置 service>TelegramCard | 设置>通知 `/settings/notify` TG 区块（通知配置不变） | 截图设置（TG 区块）；telegram 单测 |
| TG AI 运维（新增） | — | 并入同一 TG 区块：管理员白名单、运维开关、webhook 一键设置、状态查看；指令/AI 自然语言见 `docs/TELEGRAM-OPS.md` | 截图设置（TG 区块）；`telegram-ops` 单测 |
| AI 配置（新增） | — | 设置>AI `/settings/ai` 独立设置项（OpenAI 兼容 baseUrl/model/key，key 不回显、置空保存=不修改；环境变量优先） | 截图设置（AI）；`AiSettings.vue` |
| 定时任务 | 设置 service>CronCard | 设置>定时任务 `/settings/cron` | 代码 `SettingsView.vue` |
| DNS 覆盖 | 设置 service>DnsOverrideCard | 设置>转换与输出 `/settings/transform` | 代码 `SettingsView.vue` |
| 公开页开关/Hero/公告/留言 | 设置 basic/home 分散 | 开关与伪装/自定义登录路径在设置>基础（BasicSettings）；Hero/公告/留言管理在设置>公开页 `/settings/public`（HomeSettings）；自定义 HTML 页同页（CustomPageSettings，存量兼容） | 代码；截图设置/公开页 |
| 伪装页/自定义登录路径 | 设置 basic>Web 访问 | 设置>基础（同上），伪装行为不变 | 代码；`Entrance.vue`、disguise 单测 |
| 测速 | 节点行内+动作区 | 订阅源节点 tab：行内/inspector 单测 + 批量测速（批量工具栏） | 代码 `SourcesView.vue` |
| 节点排序（新增选择器） | 仅拖拽+按地区重排按钮 | 订阅源节点 tab 排序选择器：手动拖拽/名称/协议/地区国家/延迟（未测速排最后并提示先测速）/添加时间/启用状态，升降序切换，选择存本地偏好；只影响展示顺序、不改变订阅输出（输出归处理规则排序算子），自动排序时拖拽禁用并提示；原「按地区重排保存」按钮保留（改存储顺序） | 截图节点页排序（桌面+移动）；`node-sort` 单测 |
| 客户端管理 | 设置 client tab | 设置>转换与输出（ClientSettings） | 代码 `SettingsView.vue` |
| 改管理员密码 | 设置 system 长页中段 | 设置>安全 `/settings/security` 首位：强制验旧密码、新密码≥8 位、改后吊销全部旧会话 | 截图设置（安全）；security 单测 |
| 安全状态/默认 token 强提示 | 默认密码横幅 | 全局横幅（默认密码/默认 token）直达安全设置；安全页生成高熵 token（填入待保存，不自动轮换、不断已分发链接）；SSRF 内网白名单开关（默认关）在安全页 | 截图概览/设置（安全）；`AdminLayout.vue`、`SecuritySettings.vue` |
| GitHub OAuth 登录（新增） | — | 登录页 GitHub 按钮（配置后显示）；安全页显示启用状态；配置见 `docs/MIGRATION.md` | 截图登录页；security 单测 |
| 存储类型/迁移/节点持久化 | 设置 system | 数据 `/data` 存储与迁移状态（类型/D1 绑定/持久化开关状态+迁移入口）；高级设置 SystemSettings 仍可改存储与迁移 | 代码 `DataView.vue` |
| 外部 API | 设置 system | 设置>高级 `/settings/advanced`（SystemSettings 内） | 代码 |
| 恢复出厂 | 设置 system | 设置>高级底部危险区（二次确认） | 截图设置（高级）；代码 `SettingsView.vue` |
| 日志 | 仪表盘头卡、组卡 | 数据 `/data` 日志入口 + 组卡保留日志按钮 | 代码 `DataView.vue`、`MySubscriptionsView.vue` |
| 版本提示/默认密码横幅 | 全局 | 全局保留，横幅直达安全设置 | 代码 `App.vue`、`AdminLayout.vue` |
| 主题/语言/登出 | 顶栏动作组 | 顶栏保留（主题三态：跟随系统/浅色/深色；背景预设在设置>基础）；布局切换随 legacy 退役移除 | 截图明/暗；`theme` store |
| 搜索/筛选/排序/批量操作 | 各列表页分散 | 订阅源：搜索+状态/协议/地区筛选、拖拽排序、按地区排序、去重、节点分组管理、多选浮动批量工具栏（启停/刷新或测速/移动分组/删除，全选/反选） | 截图订阅源；`SourcesView.vue` |
| 节点预览 | 组卡 | 组卡「预览节点」保留 | 代码 `MySubscriptionsView.vue` |
| 保存语义 | 三种并存 | 收敛为二：数据/设置「脏标记+浮动保存条（保存/放弃）」；即时操作（改密、TG 测试/webhook、WebDAV 测试）标注立即生效 | 截图设置保存条；`AdminLayout.vue`、`SettingsView.vue` |
| 命令面板（新增） | — | Cmd/Ctrl+K：跳页面（含设置子页/订阅源 tab）、搜订阅与节点、新增订阅、复制分组链接 | 截图命令面板；`CommandPalette.vue` |
| 概览（新增落地页） | 仪表盘 | `/overview`：指标卡（订阅/节点/订阅组/剩余流量+最近刷新）、待处理事项（拉取失败/过期/低流量/临期/零节点/未被引用）、快捷操作（新增、批量导入、复制常用组链接） | 截图概览；`OverviewView.vue` |
| 公开页（重做） | `/`、`/explore` | 新版式：站点名+主题/语言、组列表可搜索、每项复制/二维码/格式切换/一键导入、FAQ 三步引导、空状态；只展示管理员明确公开内容，服务端拼链接下发 | 截图公开页+空状态；`PublicProfilesView.vue` |
| 登录页（重做） | 自定义路径/`/login` | 单一玻璃面板：密码+提交，配置 OAuth 后显示 GitHub 登录；自定义路径与伪装行为不变 | 截图登录页；`Login.vue` |

## 核心任务步数（新旧对比）

步数口径：从已登录落地页出发，每次点击/提交计 1 步，输入内容不计。

| 任务 | 旧版 | 新版 | 说明 |
| --- | --- | --- | --- |
| 建组并复制链接 | 5–6 步（进订阅组页→新建→填表→保存→回列表→打开复制弹窗→复制，且保存必须在复制前） | 3 步（订阅组页「新建订阅组」→抽屉内填基本信息/选来源后点「保存并查看链接」直达输出步→复制） | 消除「保存须在复制前」顺序坑；概览复制常用组链接 1 步 |
| 改管理员密码 | 3 步+长滚动（设置→system tab→滚动到中段改密区→提交） | 2 步（设置>安全首位即改密表单→提交；或点默认密码横幅直达） | 新增强制验旧+≥8 位校验，不增加步数 |
| 新增订阅 | 约 4 步（进订阅页→打开表单→填链接/名称→保存→再点刷新看节点数） | 2 步（概览/订阅源「添加来源」→粘贴自动识别预览→确认添加，自动拉取并汇报节点数/流量/到期） | 名称自动识别可改，高级选项默认折叠 |
| 批量导入 | 约 4 步（找入口→打开导入弹窗→粘贴→确认，无分类预览） | 2 步（同一添加抽屉粘贴多行→识别分组预览勾选→确认添加） | 订阅/节点/无效自动分类，重复默认不勾选 |

## 已退役/行为变化（非丢功能）

- legacy 三栏单页布局与布局切换入口退役；旧地址重定向到新页面（见上表）。
- 非白名单 Telegram 消息改为静默忽略（原回复无权限）；旧 TG 写命令与直贴导入新增二次确认。
- 公开接口不再下发裸 `profileToken`，只下发服务端拼好的链接；关闭公开页时公开接口不再返回分组。
- 改密强制验旧密码、新密码至少 8 位；改密/注销所有设备吊销全部旧会话。
- 备份导入默认不覆盖 token 类字段（显式勾选才覆盖）。
- 上游订阅拉取默认拦截内网地址（SSRF 强校验），自建内网源需在安全设置打开白名单开关（默认关）。
- 详见 `CHANGELOG.md` 与 `docs/MIGRATION.md`。
