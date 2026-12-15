# SubBoost 与 MiSub 互补性分析

> 分析日期：2026-12-15。对象：SubBoost v2.12.0（github.com/SubBoost/subboost，浅克隆只读分析，未运行其代码）与本仓库当前代码。
> 结论先行：MiSub 在多客户端输出、操作符链、模板转换、DNS 安全默认值上已经不弱于 SubBoost；真正的互补点集中在 **Clash/Mihomo 输出的「可配置粒度」**——分流组逐个开关、链式代理可视化配置、按组过滤成员、监听端口。建议只借鉴功能思路、在现有生成器上加默认关闭的增强层，不引入其任何代码与数据。

## 1. 许可证边界（硬约束）

- SubBoost 为 **AGPL-3.0-only**（其 `LICENSE`、`README-CN.md`「开源许可」一节）；MiSub 为 **MIT**（本仓库 `LICENSE`）。AGPL 代码一旦并入并通过网络提供服务，会触发向用户提供对应源码的义务，与 MiSub 的 MIT 分发模式冲突。
- 因此只允许借鉴**功能思路与公开的 Mihomo 配置语义**（`dialer-proxy`、`listeners`、`rule-providers`、`nameserver-policy` 等是 Mihomo 官方配置字段，不属于 SubBoost），全部自己实现。
- 绝不复制：其源码、UI 文案、组名/模块清单的编排、规则集索引数据（如其 `packages/core/src/rules-database.ts` 的精选索引）、默认 DNS 服务器列表的编排、地区关键词表。
- 需要 geosite/geoip 规则集时，直接引用上游 MetaCubeX/meta-rules-dat（本仓库 `builtin-rules-provider.js` 已在用 jsDelivr 镜像 `METARULES_BASE`），不经 SubBoost 的索引转手；新增条目按上游仓库实际文件名核对后自己添加。
- 本文档只描述功能与文件位置，不摘录其实现代码。

## 2. SubBoost 功能地图（以代码为准）

单客户端（仅 Clash/Mihomo YAML）深度优化，核心在 `packages/core/src/`：

| 功能 | 证据文件 | 说明 |
|---|---|---|
| 链式代理/中转组 | `generator/chain.ts`、`subscription/dialer-relay-group-names.ts`、`types/template-config.ts` | 多个中转组，每组选 relay 节点 + target 节点 + 组类型（select/url-test/fallback/load-balance/direct-first/reject-first），给 target 节点写 `dialer-proxy`；导入节点自带的 `dialer-proxy` 会被剥离（`subscription/imported-node-controls.ts`）防环路/劫持 |
| 精确分流模块 | `generator/proxy-group-modules.ts`（36 个模块）、`generator/rules.ts`、`generator/proxy-groups.ts` | 每个服务一个模块（组 + geosite/geoip `.mrs` 远程规则集），可逐个启用/禁用、改名、拖拽规则顺序（`ruleOrder` 持久化归一化）；minimal/standard/full 三档模板只是模块子集 |
| 远程规则集索引 | `rules-database.ts`（约 300+ 条精选索引）、`rules/`（自定义规则、自定义规则集、批量导入、规则格式往返） | 高级模式可搜索启用任意 geosite/geoip 集；支持用户自定义远程规则集与单条自定义规则（类型/值/目标组/no-resolve） |
| DNS 防泄露 | `generator/dns.ts`、`types/config.ts` 的 `DNSConfig`、`dnsYaml` 字段 | 默认 fake-ip + fallback/fallback-filter + fake-ip-filter；「基础和 DNS 配置」是一段可编辑 YAML 文本与生成结果合并；国内 GeoIP 规则 `no-resolve` 开关 |
| 节点批量管理 | `packages/ui/.../node-management/bulk-edit-dialog.tsx`、`node-name-template.ts` | 对已导入节点批量重命名（模板占位符）、删除、设置监听端口；改名会同步更新组/链引用（`subscription/node-name-references.ts`） |
| 监听端口 | `generator/group-listeners.ts`、`types/config.ts` 的 `listenerPorts` | 节点级与策略组级本地 mixed 监听（Mihomo `listeners`，proxy 指向节点/组绕过 rules），含端口冲突校验（与 mixed-port、基础 YAML 已有 listeners 互斥） |
| 按组高级过滤 | `proxy-group-advanced.ts`、`types/config.ts` 的 `ProxyGroupAdvancedConfig` | 每组可按导入源（sourceIds）、地区（11 个地区预设）、包含/排除正则过滤成员，另有额外成员/排除成员/成员顺序/组类型/负载均衡策略/独立测速 URL |
| 刷新智能匹配 | `subscription/source-node-refresh.ts`、`node-identity.ts`、`node-source-state.ts` | 订阅刷新时按节点内容身份合并新旧节点，保留用户改名、监听端口、链引用等本地编辑，识别已删除节点 |
| YAML/多格式导入 | `parser/clash-yaml.ts`、`parser/platform/`（Surge/QX/Loon 行解析） | 订阅链接、YAML 文件、节点链接导入；解析整份 Clash 配置而非只抽 proxies |
| 其他 | `generator/shared-health-checks.ts`、`subscription/proxy-providers.ts`、`subscription/auto-update-*.ts` | 共享健康检查去重、proxy-providers 输出、定时刷新与失败策略 |

定位差异：SubBoost 是「单份 Clash 配置的深度编辑器」（有状态、逐节点编辑、Docker/公益服务部署）；MiSub 是「多订阅聚合 + 多客户端输出的订阅管理器」（Cloudflare Pages Functions + KV/D1，操作符链、模板转换、TG AI 运维）。互补方向是把前者的 Clash 配置粒度，嫁接到后者的 Clash 输出路径上，而不是改 MiSub 的产品形态。

## 3. MiSub 现状对照（已有 / 弱 / 无，文件级证据）

### 已有且不弱

- **DNS 安全默认值**：`functions/modules/subscription/safe-dns.js`（290 行）已有 fake-ip、`nameserver-policy`（cn/private 走国内、非 cn 走带 `#🌐 DNS 出口` 组后缀的 IP 型 DoH）、`respect-rules`、`proxy-server-nameserver`、`direct-nameserver`、clean/polluted 两档模式、用户 `customDnsOverride` 整段覆盖，且同步生成 sing-box DNS。SubBoost 默认配置没有 nameserver-policy 分流与 DNS 出口组，这一项 MiSub 反而更完整。
- **链式代理生成**：`mihomo-chain-proxy.js`（213 行）已实现模板声明 `custom_chain_proxy` → 落地副本 + `dialer-proxy` + 防环路；`builtin-clash-generator.js:94` 的 `applyMihomoRelayDialerProxy` + `builtin-rules-provider.js` 的 `RELAY` 档位提供开箱链式版。生成能力已有，缺的是配置入口（见下）。
- **分流档位与远程规则**：`builtin-rules-provider.js`（819 行）有 BASE/STD/FULL/RELAY 四档 `POLICY_GROUPS`、ACL4SSR/MetaCubeX 远程 provider、版本钉住（`PINNED_RULE_REVISIONS`）、AI 服务规则、组引用修剪（`pruneProxyGroups`）。
- **节点批量处理（规则式）**：操作符链 `functions/utils/operator-runner.js`（filter/rename/sort/dedup/script）+ `docs/OPERATOR_CHAIN_GUIDE.md`，重命名模板占位符、地区/协议过滤、排序权重均已覆盖 SubBoost 的批量重命名与筛选的大部分价值，且刷新后自动重放、不怕订阅更新冲掉。
- **地区组**：`region-groups.js` 按地区识别分组，支持 overrides。
- **YAML 导入解析**：`functions/utils/clash-to-url.js`、`functions/modules/utils/node-parser.js`（含 proxy-providers、sing-box JSON 识别）已能从 Clash YAML 抽节点。
- **多客户端输出**：clash/surge/loon/quanx/singbox/egern 生成器与模板渲染器（`builtin-*-generator.js`、`template-renderers/`）——SubBoost 没有，是 MiSub 的护城河，增强项不得破坏它。

### 弱（有基础，粒度/入口不足）

- **分流组不可逐个开关**：四档是写死的组集合（`POLICY_GROUPS`），用户想要「STD + 游戏组」或「FULL 去掉某组」只能改用整份自定义模板。SubBoost 的 36 模块逐个开关是其核心体验。
- **链式代理无可视化配置**：只能写 INI 模板的 `custom_chain_proxy` 或用固定的 RELAY 档（入口节点/常用节点写死）；不能在 UI 里选「哪些节点作中转、哪些节点走链、组类型」，也不能建多个中转组。`src/` 内无 chain 相关 UI（grep 无命中）。
- **按组过滤成员**：操作符 filter 是对整个订阅组生效的全局过滤；模板渲染支持组 `filter`（`template-renderers/render-clash.js:262`），但内置生成路径没有「某组只放某来源/某地区/正则命中节点」的配置。节点来源信息在聚合时未透传到生成器。
- **自定义规则/规则顺序**：内置路径无单条自定义规则插入与顺序调整，只能走模板；`rule-template-handler.js` 管的是整份模板。
- **刷新保留逐节点编辑**：`functions/services/node-persistence-service.js` 的指纹是订阅配置级快照失效判断，不是逐节点身份合并；机场节点没有「改名/禁用/监听端口」这类逐节点覆盖层（手动节点有，机场节点靠操作符规则表达）。操作符式表达其实更耐刷新，逐节点覆盖只在例外个案时有价值。
- **DNS 预设选择**：只有 clean/polluted + 整段 YAML 覆盖，没有「DoH 服务商/fake-ip-filter 强度」等中间档预设 UI；`dnsMode` 可由 URL 参数与 config 传入（`main-handler.js:1297` 起）。

### 无

- **监听端口（listeners）**：`functions/` 与 `src/` grep `listeners` 零命中。节点级/组级本地端口固定出站是 SubBoost 独有项，Mihomo 原生支持。
- **远程规则集目录搜索启用**：无 geosite/geoip 集索引与勾选 UI（也不建议照搬其索引，见 §5）。
- **proxy-providers 形态输出**：能解析入站的 proxy-providers，不能把聚合结果以 proxy-providers 形式输出给下游 Mihomo 拉取。

## 4. 互补点清单（价值 / 成本 / 风险排序）

评分：价值、成本、风险均为高/中/低；排序按「价值÷(成本×风险)」。

| # | 互补点 | 价值 | 成本 | 风险 | 理由 |
|---|---|---|---|---|---|
| 1 | 分流组模块化开关（内置 Clash 路径） | 高 | 中 | 低 | 直击「四档写死」痛点；组与规则已在 `builtin-rules-provider.js`，做的是把组定义拆成可勾选模块 + 规则随组联动，纯增量 |
| 2 | 链式代理组可视化配置（多中转组） | 高 | 中 | 中 | 生成器已有（`mihomo-chain-proxy.js`），缺 settings 结构 + UI 选节点；风险在节点名引用失效（刷新后节点消失须静默降级）与 dialer 环路校验 |
| 3 | DNS 预设注入（在现有 safe-dns 上加预设档） | 中 | 低 | 低 | 基础已强，只差中间档预设（如 DoH 组合、fake-ip-filter 扩展、sniffer 开关打包）；改动面小、易验证 |
| 4 | 按组过滤成员（来源/地区/正则） | 中高 | 中 | 中 | 与 #1 同属组配置层，可共用结构；成本在把节点来源透传进生成器，风险在组为空时的兜底 |
| 5 | 监听端口（节点/组 listeners） | 中 | 低中 | 中 | 生成逻辑简单（拼 `listeners` 数组 + 端口冲突校验）；价值限于 Mihomo 桌面/路由器用户；风险是端口冲突导致客户端整份配置加载失败，须严格校验 |
| 6 | 自定义规则插入 + 顺序 | 中 | 中 | 中 | 高级用户刚需，但模板路径已能实现；内置路径加「前置/后置自定义规则行」即可覆盖大半，不必做拖拽排序 |
| 7 | 逐节点覆盖层 + 刷新智能匹配 | 中 | 高 | 高 | 与操作符链理念部分重叠；逐节点状态与机场刷新对账复杂，易出「改名丢了/僵尸节点」类问题；仅当用户明确要例外个案编辑时再做 |
| 8 | proxy-providers 输出形态 | 低中 | 中 | 低 | 下游再聚合场景小众；可作为输出参数实验项 |
| 9 | 规则集目录搜索 | 低 | 高 | 中 | 索引维护成本高且有许可证雷区（不能抄其索引）；用「用户填 geosite 名 → 拼上游 URL」的自由输入替代 |

## 5. 推荐落地项（Clash/Mihomo 输出增强）

统一约束（每项都必须满足）：

- **默认关**：新选项缺省关闭/为空时，输出与当前版本逐字节一致（加回归测试锁定旧输出快照）。
- **旧订阅链接行为不变**：不新增必填参数、不改变现有参数语义；增强只由 settings 决定，不靠改 URL。
- **只新增 settings 字段**：不改现有字段结构；建议收敛在一个新对象下，便于整体开关与回滚，例如：

```jsonc
// settings 新增字段（示意，命名落地时定）
"clashEnhance": {
  "enabled": false,
  "groups": { "enable": [], "disable": [] },        // #1 模块开关
  "groupFilters": { "<组名>": { "regions": [], "sources": [], "include": "", "exclude": "" } }, // #4
  "chainGroups": [ { "name": "", "relay": [], "targets": [], "type": "select" } ],              // #2
  "dnsPreset": "",                                    // #3，空=现状
  "listeners": [ { "target": "", "port": 0 } ],       // #5
  "customRules": { "prepend": [], "append": [] }      // #6
}
```

- 仅作用于 Clash/Mihomo 内置生成路径（`builtin-clash-generator.js` / `builtin-rules-provider.js`）；surge/loon 等其他客户端输出不受影响，模板转换路径不受影响。
- 节点引用一律按名称匹配、匹配不到静默跳过（订阅刷新后节点改名/消失不能让整份配置报错）；组过滤后为空时回退到全量或移除该组并同步删规则，沿用 `pruneProxyGroups` 的修剪思路。

### P0-1 分流组预设模块化

把 `POLICY_GROUPS` 四档重构成「模块注册表」：每个模块 = 组定义 + 关联规则行 + 远程 provider 依赖；四档变成模块子集预设（保持现有四档输出不变），`clashEnhance.groups.enable/disable` 在档位基础上增减。新增模块（如按上游 geosite 名自建的服务组）只加注册表条目。UI 在设置页做勾选列表。验收：四档旧快照不变；勾选增减后组、规则、provider 三者一致（无悬空 RULE-SET、无空组）。

### P0-2 链式代理组生成（配置入口）

复用 `mihomo-chain-proxy.js` 的模型变换：把 `clashEnhance.chainGroups` 翻译成其已支持的链式声明喂给现有逻辑，或在 `builtin-clash-generator.js` 内按同一语义生成中转组 + 给 target 节点副本写 `dialer-proxy`（与 RELAY 档的 `applyMihomoRelayDialerProxy` 合并路径，避免两套实现）。UI：选 relay 节点集、target 节点集、组类型；校验 relay 与 target 不重叠成环、组名不与现有组冲突。仅 Mihomo 语法客户端生效（沿用现有 `enableMihomoSyntax` 判断），非 Mihomo 降级为普通组。验收：关闭时输出不变；开启后 Mihomo 能加载、无 dialer 环路、target 原节点仍可直连选择。

### P0-3 DNS 配置注入预设

在 `safe-dns.js` 的 `resolveSafeDnsConfig` 前加预设层：`dnsPreset` 取值如 `default`（现状）/ `doh-strict`（境外全 DoH + 更全 fake-ip-filter）/ `minimal`（关 fake-ip、redir-host）等，预设只产出 override 对象再走现有安全解析，`customDnsOverride` 优先级仍最高。服务器组合自己选型（用公共 DoH 的事实性地址），不抄 SubBoost 的列表编排。验收：空预设输出不变；每档预设过现有 safe-dns 测试并新增快照。

### P1（后续项）

- **按组过滤**（#4）：与 P0-1 共用模块结构；先做地区/正则（数据已有），来源过滤需在聚合层给节点打来源标记再透传，单独排期。
- **监听端口**（#5）：生成 `listeners` + 端口冲突校验（与 mixed-port 7890、external-controller 9090 及彼此互斥，冲突时整项丢弃并在 UI 报错，不输出坏配置）。
- **自定义规则前置/后置**（#6）：文本行输入、做基本格式校验（类型白名单、目标组存在），不做拖拽排序。
- **自由规则集输入**（替代 #9）：用户填 geosite/geoip 名 + 目标组，按上游 MetaCubeX URL 规则拼 `.mrs` provider，不维护索引目录。

### 明确不做

- 不复制 SubBoost 任何代码、文案、模块/组名编排、规则集索引、DNS 列表编排、地区关键词表（AGPL 边界，§1）。
- 不做逐节点覆盖层 + 刷新智能匹配（#7）：与操作符链重叠、状态对账成本高；例外个案用操作符正则或手动节点解决。用户明确提出再评估。
- 不做规则集目录搜索（#9）、不做完整可视化配置编辑器克隆、不引入其 Docker/服务端形态。
- 不把增强设为默认开、不改旧链接参数语义、不让 Clash 增强影响其他客户端输出。
- 不剥离/改写导入节点自带字段的现有行为之外的事——`dialer-proxy` 劫持防护可作为独立小项评估（导入 YAML 节点带 dialer-proxy 指向外部组时，当前 `stripInternalProxyFields` 是否覆盖需单独核查），不与本批捆绑。

## 6. 一句话总结

SubBoost 强在「一份 Clash 配置的可配置粒度」，MiSub 强在「聚合与多端输出」；最值得借的是组模块开关、链式组配置入口、DNS 预设三件小事，全部以默认关闭的 settings 增量落在现有 Clash 生成器上，旧链接零感知。
