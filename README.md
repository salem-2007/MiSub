# MiSub（salem-2007 改造版）

> 基于 [imzyb/MiSub](https://github.com/imzyb/MiSub) 的个人改造版，部署在 Cloudflare Pages 上。中文说明即本文件，土耳其语说明见 [README-tr.md](README-tr.md)。

<div align="center">

**订阅聚合管理面板：机场订阅 + 手动节点 → 订阅组 → 多客户端订阅链接**

[![Version](https://img.shields.io/badge/version-v2.8.0-neutral.svg)](CHANGELOG.md)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-orange.svg)](https://pages.cloudflare.com/)
[![Vue 3](https://img.shields.io/badge/Vue-3.x-green.svg)](https://vuejs.org/)

</div>

Current version: `v2.8.0`（基于上游 v2.8.0 的改造版，版本号与上游保持一致）

## 这是什么

MiSub 把多个机场订阅和手动添加的节点集中管理，按订阅组组合、经处理规则加工后，生成 Clash/Mihomo、sing-box、Loon、Shadowrocket 等客户端可直接导入的订阅链接。

本仓库是 salem-2007 在上游 v2.8.0 基础上的一次全面改造：界面、布局、安全和节点检测都重做过，但**数据结构、订阅链接和部署方式与上游完全兼容**，旧数据可直接升级。

## 改造版功能

### 界面与布局

- **Liquid Glass 简洁色**：黑白灰中性色、三档玻璃材质、明暗三态（跟随系统/浅色/深色）、背景壁纸预设与慢速光晕动画，支持 reduced-motion / reduced-transparency 降级。
- **单外壳布局**：桌面玻璃侧栏分组导航 + Cmd+K 命令面板，移动端底栏 + 抽屉；旧 `/dashboard*` 地址自动重定向。
- **启动动画与动效**：可跳过的启动画面、首页遮罩标题、页面错峰转场（motion-v）。
- **新 Logo**：石墨底白色 M 折线，含 favicon 与各尺寸图标。

### 公开页

- 左右两栏首屏：左标题与统计，右订阅组预览卡（节点数、流量条、二维码、复制/一键导入）。
- 顶部悬浮 dock 栏：订阅 / 客户端 / 使用说明 / 留言板锚点导航，滚动不透字，当前区高亮。
- 客户端按 UA 识别平台（iOS/Android/Windows/macOS/Linux/HarmonyOS），只展示当前平台主要客户端，其余折叠；推荐标签最多 2 个。
- 复制三步状态（复制链接 → 选客户端 → 导入），复制成功有下一步引导。
- 留言板：留言列表、写留言（普通留言/功能建议/问题反馈）、站长回复，后台可管理。
- 页脚附 GitHub 仓库链接。

### 订阅源与节点管理

- **订阅源卡片网格**：节点数、流量用量条、到期、更新时间、启用开关一目了然；点卡打开详情抽屉。
- **流量/到期四级预警**：正常/注意/警告/严重，阈值可在设置里配置（默认流量 80%/90%、到期 7/3 天）。
- **多选模式**：复选框只在点「选择」进入多选后显示，批量操作浮动栏随之出现。
- **手动节点四行卡片**：名称/地区/启用、协议/延迟/IP 类型/风险、ASN/运营商/地区匹配、检测/编辑/删除。
- 节点排序：名称/协议/地区/延迟/添加时间/启用状态/手动拖拽，升降序持久化。
- 添加流程优化：智能识别、自动命名、批量导入预览。

### 节点检测、IP 质量与黑名单

- **入口 IP 检测**：DoH 解析、ASN/运营商、机房/VPN/Proxy/Tor/Abuse 标记、IP 类型与风险等级（含判定依据）、地区匹配，结果缓存 24 小时。
- **两级可用性检测**：Workers 轻量连通检测；真实代理检测为**可配置的外部服务接口，需自备**（如自建 sing-box/mihomo 检测服务），未配置不影响核心功能。
- **节点黑名单**：稳定指纹识别（改名不绕过）、软删除、批量排除/恢复、订阅刷新时继续排除、统一输出过滤（所有客户端格式一致过滤已排除节点）。
- 批量检测任务：排队、进度、重试、超时、并发控制、可取消。

### 转换与输出

- 多客户端输出：Clash/Mihomo、sing-box、Surge、Loon、Quantumult X、Shadowrocket、V2rayN/NG、Base64 等。
- **Clash 增强**（默认关，关闭时输出与旧版逐字节一致）：分流组启停、DNS 预设、链式代理组、监听端口、自定义规则前置/后置。
- 操作符链：过滤、正则重命名、脚本/DSL、排序、智能去重，带管线预览。

### 安全加固

- 管理员密码 PBKDF2 哈希惰性迁移（旧明文自动升级并备份，环境变量优先）。
- **GitHub OAuth 登录**：设置页内分步配置引导（回调地址一键复制），用户名白名单必填，密码登录保留备用。
- 登录限速锁定、会话版本吊销、CSRF/CORS 白名单、安全响应头、SSRF 防护（内网白名单开关默认关）。
- 公开接口不下发裸 token；默认 token 强提示生成高熵值，不断旧链接。
- 备份导入字段校验，token 默认不覆盖。

### 运维

- **Telegram AI 运维**：在原 TG 机器人设置里开启，白名单 Chat ID、写操作二次确认、指令与 AI 自然语言管理（AI 为 OpenAI 兼容接口，可接自有中转站），审计脱敏。
- 设置去重与搜索：重复项合并、高频在前、搜 Token/备份/DNS 直达分区。
- 备份/恢复（含 WebDAV）、定时刷新、外部管理 API（Bearer token 保护的 `/api/ext/v1`）。

## 部署

部署形态与上游一致：**Cloudflare Pages + Pages Functions**，存储二选一或并存：

- **KV**：绑定名 `MISUB_KV`，简单部署够用。
- **D1**：绑定名 `MISUB_DB`，写入量大或需要结构化存储时用。

步骤：

1. Fork 本仓库，在 Cloudflare Pages 里连接该仓库，构建命令 `npm run build`，输出目录 `dist`。
2. 在 Pages 项目设置里绑定 KV（`MISUB_KV`）和/或 D1（`MISUB_DB`）。
3. 设置环境变量（见下），重新部署。
4. 首次登录后立即修改默认密码，并在设置里把默认订阅 token 换成高熵 token。

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `ADMIN_PASSWORD` | 管理员密码（设置后以环境变量为准，设置页改密会被拒绝并提示） |
| `COOKIE_SECRET` | 会话签名密钥，建议设置随机长字符串 |
| `CORS_ORIGINS` | 允许的跨域源，逗号分隔确切源 |
| `GITHUB_CLIENT_ID` | GitHub OAuth App 的 Client ID（可选，也可在设置页填） |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth App 的 Client Secret（只放平台环境变量，不要写进代码） |
| `GITHUB_ALLOWED_USERS` | 允许登录的 GitHub 用户名或数字 ID，逗号分隔，白名单必填 |

GitHub OAuth 回调地址为 `https://<你的域名>/api/auth/github/callback`，设置 → 安全 → GitHub 登录里有分步引导和一键复制。

### 本地开发

```bash
npm install
npm run dev        # 前端开发
npm run build      # 构建
npm run test:run   # 单元测试
```

## 旧数据兼容与迁移

- 所有旧 KV key、D1 表名/字段、环境变量名、绑定名保留，只新增，不删字段、不重建数据库。
- 旧密码（环境变量 / 设置里改过的明文 / 默认 `admin`）全部可登录；明文密码首次登录后自动迁移为 PBKDF2 哈希并备份旧值供回滚。
- 已分发的订阅链接 token 继续有效，不强制轮换（只强提示）。
- 旧后台地址保留重定向；schema 迁移幂等，可重复执行。
- 升级前建议先在后台导出一份备份。详细迁移与回滚说明见 [docs/MIGRATION.md](docs/MIGRATION.md)。

## 更新日志

### v2.8.0 (改造版)

界面、布局、安全、节点检测与 TG AI 运维的全面改造，详见 [CHANGELOG.md](CHANGELOG.md)。

## 文档

- [迁移与回滚](docs/MIGRATION.md)
- [功能对照表](docs/FEATURE-MAP.md)
- [节点检测](docs/NODE-INSPECTION.md)
- [Telegram AI 运维](docs/TELEGRAM-OPS.md)
- [设置审计](docs/SETTINGS-AUDIT.md)

## 致谢与许可证

本项目基于 [imzyb/MiSub](https://github.com/imzyb/MiSub) 改造，感谢上游作者与贡献者。MiSub 本身源自 CF-Workers-SUB，感谢 CM 的开源贡献。

[MIT License](LICENSE)
