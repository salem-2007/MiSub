# 节点检测引擎、黑名单与统一输出过滤层

本文档对应开发任务第五至十三部分的后端实现。状态口径严格区分：
**已完成并测试** / **已实现未真实环境验证** / **暂未实现**，不虚报。

## 1. 架构总览

```
functions/modules/inspection/
  node-identity.js       节点稳定身份指纹（纯逻辑）
  inspection-settings.js 检测设置数据模型（纯逻辑，settings.nodeInspection）
  blacklist.js           黑名单软删除（纯逻辑）
  output-filter.js       统一订阅输出过滤层（纯逻辑）
  refresh-sync.js        订阅刷新同步与摘要（纯逻辑）
  ip-intel.js            入口 IP：DoH / 情报 / IP 类型 / 风险 / 地区匹配
  availability.js        两级可用性：Workers 轻量 + 外部真实代理检测客户端
  batch-tasks.js         批量任务模型/本地执行器/缓存键/Queues 可选入队
  inspection-store.js    存储层（增量业务键，KV 与 D1 settings 表通用）
  inspection-service.js  统一引擎服务（清单/检测/自动排除/任务执行/刷新同步）
  inspection-handler.js  管理 API（/api/node-inspection/*，需管理员登录）
src/utils/node-inspection.js  前端纯逻辑（标签/设置模型/结果→intel 映射/黑名单候选/任务进度）
src/lib/node-inspection-api.js 前端 API 封装（/api/node-inspection/*）
src/components/settings/sections/NodeInspectionSettings.vue  设置「节点检测」分区
src/components/settings/sections/BlacklistManager.vue        黑名单管理 UI
```

机场订阅节点与手动节点共用同一套身份、检测接口、结果模型与状态管理。
节点内部仍以 URL 字符串流转（既有架构），检测层在运行时解析，
**节点 URL/UUID/密码不写入黑名单、检测状态、检测历史、任务记录与日志**。

## 2. 节点稳定身份指纹（已完成并测试）

- 规范化配置：协议别名归一（hy2→hysteria2、socks5→socks 等）、
  服务器小写/去尾点/IDN punycode、IPv6 RFC5952 压缩、默认端口补齐
  （trojan/vless/hysteria2/tuic/anytls/naive/https=443、http=80、socks=1080）、
  UUID 小写、关键连接参数白名单（security/sni/flow/type/path/host/
  serviceName/alpn/fp/pbk/sid/spx/cipher/plugin/obfs 等 Reality/TLS 参数）。
- 排除名称、备注、排序、分组、udp/tfo 等非身份字段：**改名不能绕过黑名单**。
- 同一服务器不同 UUID/密码指纹不同（多账号区分）。
- 支持 URL、Clash/Mihomo proxy 对象、sing-box outbound 三种输入，
  等价写法（SS 两种编码、Clash 对象 vs URL）同指纹。
- 指纹 = HMAC-SHA256(服务端密钥, 规范化序列化) 十六进制。
  密钥来源：环境变量 `NODE_IDENTITY_SECRET`（或 `MISUB_NODE_IDENTITY_SECRET`）
  优先，否则复用已持久化的会话密钥 `SYSTEM_COOKIE_SECRET`（部署后稳定）。
  两者都不可用时降级为带域分隔的 SHA-256，结果标记 `hmac:false`。
- 身份可信度：`high`（服务器+端口+凭据齐全）/ `medium`（无凭据）/
  `low`（无法解析，走原始串降级指纹）。批量排除预览会单列低可信度节点。
- canonical 序列化含凭据原文，只允许内存中算指纹，禁止落库/打日志/回 API。

## 3. 黑名单软删除（已完成并测试）

- 以指纹为键的软删除：不修改机场原始订阅与手动节点数据，随时恢复。
- 记录字段：指纹、展示名、协议、服务器、端口、身份可信度、
  `origin`（subscription 机场 / manual 手动 / unknown）、
  `actor`（user 用户主动 / auto 自动检测 / system）、
  sourceId/sourceName、原因、排除时间、状态（excluded / candidate）、历史。
- 单个/批量排除、批量预览（将排除/已排除/低可信度清单）、
  单个/批量恢复、失效清理（必须 `confirm:true`，未确认不执行）。
- 自动排除独立开关 `nodeInspection.blacklist.autoExcludeEnabled`，**默认关闭**；
  开启后节点可用性连续失败达到 `autoExcludeFailureThreshold`（默认 3）
  且状态为 unavailable 时自动排除（actor=auto）。
- 排除/恢复/禁用变更后清除聚合节点缓存，订阅输出立即生效；
  保护性单源缓存与 D1 快照保留完整节点，恢复后无需等机场刷新。

## 4. 订阅刷新同步（已完成并测试；真实机场未验证）

刷新路径（D1 快照刷新含 Cron/懒初始化、管理端订阅节点预览刷新）成功解析后：
订阅输出链路保持只读（不写回存储），但生成阶段每次都会查黑名单过滤，
已排除节点不会因输出拉取而重新出现。
算指纹 → 与上次基线对比 → 查黑名单 → 按订阅源策略处理 → 摘要落历史。

每订阅源独立策略（订阅对象增量字段 `nodeRefreshPolicy`，
全局默认 `nodeInspection.blacklist.defaultRefreshPolicy`）：

| 策略                      | 行为                                                            |
| ------------------------- | --------------------------------------------------------------- |
| A `keep-excluded`（默认） | 已排除节点重新出现也继续过滤                                    |
| B `allow-reacquire`       | 重新出现标记为恢复候选（candidate），仍不输出，用户恢复后才启用 |
| C `cleanup-stale`         | 成功刷新中已不存在的本源黑名单列为可清理候选，清理仍需用户确认  |

- 刷新失败/空内容只记 guard 摘要（`fetch-failed`/`empty-content`），
  **不判定机场删光节点、不清理黑名单、不更新基线、不报移除**。
- 摘要字段：added / updated（同指纹改名）/ removed / blacklistFiltered /
  unavailable / recoveredCandidates / parseFailed / total，
  历史保留最近 100 条，同源同签名去重（避免每次输出都写存储）。
- 基线（上次成功节点指纹集）存 `misub_node_refresh_state_v1`，只含指纹+名称。
- 已知限制：现有解析器静默丢弃无效行，parseFailed 目前多为 0，
  待解析器回报失败计数后接通（字段已预留）。

## 5. 统一订阅输出过滤层（已完成并测试）

- 在 `generateCombinedNodeList` 聚合去重后、算子链与格式转换前统一过滤一次；
  Clash/Mihomo/sing-box/Base64/Surge/Loon/QuanX/Egern/明文共用同一份
  过滤后节点列表，各格式结果一致（单测逐格式验证）。
- 过滤条件：黑名单已排除（含恢复候选）、节点级禁用标记、
  `hideUnavailable=true` 时检测状态为 unavailable 的节点。
  **未知/未检测/检测失败/不支持不隐藏**，未知不当不可用。
- 检测数据只存在服务端状态，从不写入节点行，公开订阅不携带
  风险评分/IP 情报/指纹等管理数据（单测验证）。
- 存储不可用时 fail-open 返回原列表：检测模块故障不拖垮订阅服务。
- 公开预览同样过滤已排除节点且不暴露指纹；管理端预览附指纹/排除状态。

## 6. 入口 IP 检测引擎（已实现；真实情报源未验证）

- DoH 解析（可配置主备，默认 Cloudflare + Google，https 强制），
  A/AAAA 分类去重；服务器为 IP 时直接分类。
- SSRF 防护：私网/保留/云元数据地址不查情报、不连通检测；
  DoH 结果逐个校验防 DNS rebinding；检测 API 需管理员登录 + 限速 +
  批量上限；只连接节点自身配置的服务器:端口，不做任意端口扫描。
- IP 情报主备数据源：ipapi.is / IPinfo 接口适配（ASN、ASN 组织、ISP、
  国家、城市、数据中心、VPN、Proxy、Tor、Abuse、移动等字段归一化）。
  **未配置 key 时返回 not-configured/未知，不调用、不模拟数据**
  （`allowKeylessIpapiIs` 显式开启才允许 ipapi.is 无 key 调用）。
- IP 类型审慎判定：判定为机房 / 判定为家宽（需 ASN 与公司双 isp 信号）/
  疑似家宽（单信号）/ 疑似商宽 / 判定为移动网络 / 无法确定，附证据列表。
- 风险等级：多信号加权（权重与阈值可配置），良好/一般/风险/未知，
  保存评分依据与数据来源；无风险字段时为未知，不把未知当良好。
- 地区匹配区分名称地区 / 入口 IP 地区 / 出口 IP 地区；
  入口不匹配时明确提示不能据此判定出口不匹配。
- IP 情报 KV/D1 缓存默认 24 小时（`cacheTtlSeconds.ipIntel` 可配置），
  缓存键含 IP；节点关键配置变化（指纹变化）后旧检测状态不被新节点命中。

## 7. 可用性两级检测

### A. Workers 轻量检测（已实现未真实环境验证）

- DNS 解析 + TCP 连通，TLS 类协议尝试 TLS 连接（`cloudflare:sockets`），
  记录耗时；结果 `proxyVerified:false`，**TCP 通不冒充代理可用**，
  轻量可达不会把状态提升为 available，只清零连续失败。
- UDP/QUIC 类协议（Hysteria/Hysteria2/TUIC/WireGuard 等）标记
  `unsupported`，不硬测。
- 本地 Node/测试环境无 `cloudflare:sockets` 时返回 checker-service-fault，
  不误判节点；真实 Workers 环境的 TCP/TLS 行为**尚未实测**。

### B. 真实代理检测（客户端已实现；检测服务本体未实现）

- 可配置外部服务：`nodeInspection.realChecker {enabled, baseUrl, apiKey, timeoutMs}`
  与总开关 `realExitEnabled`；未配置显示未配置，不影响订阅/入口检测。
- 协议约定（检测服务需按此实现）：
    - `GET {baseUrl}/health`，`Authorization: Bearer <apiKey>` →
      `{ok:true, version?:string}`（连接测试用）；
    - `POST {baseUrl}/check`，Bearer 认证，body
      `{node: "<节点URL>", timeoutMs, services: ["chatgpt",...]}` →
      `{ok:boolean, exitIp?, exitCountryCode?, latencyMs?, udpOk?,
failureType?, streaming?: {chatgpt:"accessible"|"inaccessible"|"error", ...}}`。
    - 节点凭据只出现在发往检测服务的请求体中；MiSub 侧历史只存
      出口 IP/延迟/状态。检测服务必须：受控生成 sing-box/mihomo 临时配置、
      超时与资源限制、跑完清理临时进程与配置、不把凭据写日志。
- 部署方式（可选增强，二选一）：
    - Cloudflare Containers：Linux 镜像内装 sing-box/mihomo + 上述 HTTP 服务，
      需先验证账户资格、资源限制、网络出口与协议兼容性（**未验证**）；
    - 外部 Docker：任意 VPS `docker run` 同一镜像，前面加 HTTPS 反代
      （MiSub 侧只接受 https 地址，apiKey 随机长串，防火墙只放行必要来源）。
- 检测服务不可达/返回异常 → `service-fault`，**不算节点不可用、不累计失败**。

### 状态机与流媒体（已完成并测试）

- 状态：available / unavailable / checking / not-checked /
  check-failed / unsupported；连续失败达到阈值（默认 3，可配置）
  才 unavailable，单次波动只记 check-failed，成功清零。
- 失败类型区分：dns-failure / network-failure / port-closed / tls-failure /
  proxy-handshake-failure / auth-failure / exit-request-failure /
  target-unreachable / checker-service-fault / timeout /
  unsupported-protocol / blocked-private-address。
- 流媒体/AI 可选模块：ChatGPT / Claude / Netflix / Disney+ 分服务记录
  accessible / inaccessible / not-checked / error，异常不误判节点故障；
  实际探测由真实检测服务执行，MiSub 只归一化与保存结果。

## 8. 批量任务与缓存（已完成并测试；Queues 未真实环境验证）

- 任务模型：排队、进度（total/completed/succeeded/failed）、失败重试
  （指数退避）、单项超时、并发限制（默认 5，上限 20）、取消、重试失败项。
- 任务记录只存指纹与展示元数据；执行时按指纹从当前清单解析节点，
  节点已不存在记失败，不使用历史凭据。
- 本地执行：同步小批量直接跑，大批量/`async:true` 后台执行（waitUntil），
  进度持久化到 `misub_inspection_tasks_v1`（保留最近 50 个任务）。
- Queues 可选：绑定 `MISUB_INSPECTION_QUEUE` 时入队 `{taskId, type}`；
  Pages Functions 不能消费队列，需独立 Worker 绑定同一 KV/D1 后调用
  `handleInspectionQueueBatch`（已导出，重复投递幂等）。未绑队列自动本地执行。
- 缓存按类型分有效期（dns/ipIntel/exitIp/latency/availability/streaming，
  均可配置）；IP 情报缓存已落地，其余类型以检测状态时间戳为准。

## 9. 设置模型与前端 UI（已完成并测试）

`settings.nodeInspection` 增量字段（旧设置懒迁移补默认值，不改旧字段）：

- 检测：enabled、realExitEnabled、defaultIntervalMinutes、concurrency、
  failureThreshold、timeoutMs、cacheTtlSeconds{...}、doh{url,fallbackUrl}
- IP 风险：ipIntel{primary,fallback,ipapiIsApiKey,ipinfoToken,allowKeylessIpapiIs}、
  risk{weights{vpn,proxy,tor,abuse,datacenter,blocklist},goodMax,fairMax}、
  ipType{enabled}、regionMatch{enabled}
- 黑名单：blacklist{autoExcludeEnabled,autoExcludeFailureThreshold,
  defaultRefreshPolicy,hideUnavailable,cleanupPolicy}
- 真实检测服务：realChecker{enabled,baseUrl,apiKey,timeoutMs}（https 强制）
- streaming{enabled,services}、batch{maxNodes,maxRetries}、historyRetentionDays

密钥（ipapiIsApiKey/ipinfoToken/realChecker.apiKey）只存服务端：
GET /api/settings 与检测设置接口脱敏置空 + `has*` 标记；
保存时空值表示不修改；备份导出清空且 `nodeInspection` 列入
恢复保护字段（导入他人备份不能接管检测服务指向）。
建议生产环境另用 Cloudflare Secrets 管理 `NODE_IDENTITY_SECRET`。

已知限制：`defaultIntervalMinutes` 目前只是设置字段，
**定时周期检测（Cron）暂未实现**，检测靠手动/批量触发。

## 10. 存储增量说明

复用现有存储适配器新增业务键（KV 直接存键；D1 落既有 settings 表），
不改旧表、不删旧字段、旧订阅链接不变；KV→D1 迁移清单已包含新键：

| 键                              | 内容                                              |
| ------------------------------- | ------------------------------------------------- |
| `misub_node_blacklist_v1`       | 黑名单记录（指纹键）                              |
| `misub_node_inspection_v1`      | 节点检测状态 + 历史（保留期可配置，单节点 20 条） |
| `misub_node_refresh_history_v1` | 刷新摘要历史（最近 100 条）                       |
| `misub_node_refresh_state_v1`   | 每订阅源刷新基线指纹集                            |
| `misub_inspection_tasks_v1`     | 批量任务（最近 50 个）                            |
| `misub_ip_intel_cache_v1:<ip>`  | IP 情报缓存（TTL 见设置）                         |

订阅对象增量字段：`nodeRefreshPolicy`（可选，缺失用全局默认）。
`schema.sql` 末尾附可选 D1 专用表 DDL（预留，当前运行时不依赖；
将来切表时按指纹建索引即可，数据可从上述键迁移）。

回滚：旧版代码忽略新键与新字段；删除新键即回到无黑名单/无检测状态，
不影响订阅、手动节点、订阅组与设置本体。

## 11. API 清单（均需管理员登录）

| 方法     | 路径                                               | 说明                                                                          |
| -------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| GET/POST | `/api/node-inspection/settings`                    | 检测设置（脱敏读 / 合并密钥保存）                                             |
| GET      | `/api/node-inspection/nodes`                       | 已知节点清单（无凭据，附排除/检测状态）                                       |
| GET      | `/api/node-inspection/blacklist`                   | 黑名单列表                                                                    |
| POST     | `/api/node-inspection/blacklist/preview`           | 批量排除预览                                                                  |
| POST     | `/api/node-inspection/blacklist/exclude`           | 单个/批量排除                                                                 |
| POST     | `/api/node-inspection/blacklist/restore`           | 单个/批量恢复                                                                 |
| POST     | `/api/node-inspection/blacklist/cleanup-stale`     | 清理失效（需 confirm）                                                        |
| POST     | `/api/node-inspection/nodes/disabled`              | 节点级禁用/启用                                                               |
| POST     | `/api/node-inspection/check`                       | 检测（type: entry-ip/lightweight/real-proxy/streaming/latency；async 大批量） |
| GET      | `/api/node-inspection/tasks` / `/tasks/:id`        | 任务列表/详情                                                                 |
| POST     | `/api/node-inspection/tasks/:id/cancel` / `/retry` | 取消/重试                                                                     |
| GET      | `/api/node-inspection/history?fingerprint=`        | 检测历史                                                                      |
| GET      | `/api/node-inspection/refresh-history`             | 刷新摘要历史                                                                  |
| POST     | `/api/node-inspection/refresh-policy`              | 设置订阅源刷新策略                                                            |
| POST     | `/api/node-inspection/real-checker/test`           | 真实检测服务连接测试                                                          |

节点引用方式：`fingerprints:[...]` 或 `nodes:[{url|fingerprint,...}]`
（url 只在内存算指纹）。机场节点清单来自 D1 快照或保护性缓存，
新机场需先刷新/预览一次才会出现在清单中。

## 12. 完成状态汇总

### 已完成并测试（单测覆盖）

指纹（改名不绕过/多账号区分/IPv6/SS/VMess/Clash 等价）、黑名单
预览/排除/恢复/清理确认、统一过滤（各格式一致/未知不隐藏/生成阶段过滤）、
刷新摘要与三策略/失败 guard/历史去重、DoH 解析与 rebinding 拦截、
情报归一化与主备/未配 key 降级、IP 类型与风险判定、地区匹配、
可用性状态机与阈值、流媒体归一化、批量任务并发/重试/取消、缓存 TTL、
设置迁移/脱敏/备份不含密钥、API 排除恢复闭环。

### 已实现未真实环境验证

Workers 轻量 TCP/TLS 检测（cloudflare:sockets）、ipapi.is/IPinfo 真实调用
（字段以公开文档为准，免费额度/限流未实测）、真实检测服务客户端协议、
Queues 入队与消费者入口、D1 模式下新键读写（逻辑与 KV 共用适配器）。

### 暂未实现

真实检测服务本体（Containers/Docker 镜像与 sing-box/mihomo 执行器）、
定时周期检测（Cron）、解析失败计数接通、D1 专用表运行时切换（DDL 已预留）。

前端 UI 已接通：设置页独立「节点检测」分区（/settings/inspection，含检测/IP 风险/
黑名单策略/真实检测服务连接测试与黑名单管理：已排除列表、单个/批量恢复、失效清理
确认、批量排除预览）；手动节点「检测 IP 质量 / 检测可用性 / 全部检测延迟」走后端
check API（可用性在真实检测服务已配置时用 real-proxy，否则 lightweight），结果映射
写入 node.intel 展示（入口 IP/ASN/类型/风险/地区匹配/连通性），未配置数据源显示
未配置；大批量异步任务在订阅源页显示进度并可取消。
