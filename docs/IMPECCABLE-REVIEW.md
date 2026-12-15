# Impeccable 精修评审（Operate 模式，2026-12-15）

范围：只修真实问题，不大改版式；黑白灰简洁色、数据/接口/旧链接不变。

## 发现与修复

| 项 | 发现 | 修复 |
|---|---|---|
| 正文对比 | 明色 `--text-3: #73737f` 在 surface-2/3、bg-page 上仅 4.07–4.37:1，不足 4.5:1；暗色 `#93939f` 各表面 4.62–6.25:1 达标 | 明色加深为 `#61616e`（白 6.10 / surface-2 5.70 / surface-3 5.31 / bg-page 5.45 / neutral-200 4.77:1），`main.css` 的 `--text-muted-light` 同步；暗色不改。语义色（success/warning/danger/accent）明暗各表面均 ≥4.67:1，未动 |
| 标题字距 | 全局 h1–h6 `-0.02em`，display 层级不分明；NotFound `-0.04em` 为下限 | h1 提升为 `-0.03em` + `line-height:1.12`，标题加 `text-wrap:balance`；无一处紧于 `-0.04em` |
| 卡片高程 | `.surface-card` 与 `.glass` 同时声明边框+阴影 | 内容卡只保留边框（去 `--shadow-sm`）；阴影只给浮层玻璃（顶栏/抽屉/弹窗），高程只声明一次 |
| 嵌套卡片 | 概览/公开页为单层卡片，内层用 `--surface-hover` 填充，无卡中卡 | 未发现需修项，保持 |
| Hero eyebrow/kicker | 公开页 Hero 无 eyebrow/kicker 小字行 | 无需删除；Hero 改为黑白编辑层级（遮罩大标题+一行支撑+单主动作 pill 与 ghost） |
| icon-tile-stack | 概览指标图标为单枚 38px 圆片，非堆叠瓷砖墙 | 保持，不新增 |
| 选区/caret/滚动条/焦点环 | 选区用 `--accent-soft`（10% 透明）过淡；无 caret 主题；滚动条用 Tailwind gray 裸色；焦点环已有高对比外环 | 新增 `--selection-bg`（明 24% / 暗 32% 石墨蓝灰）；`caret-color: var(--accent)`；滚动条改 `--border-strong`/`--text-3` token + `scrollbar-width:thin`，hover 仅 fine pointer；焦点环保留 |
| 状态齐全 | 公开页 loading 骨架/error+重试/空/搜索空齐全；登录 error/锁定倒计时/loading/GitHub 条件显示齐全 | 保持；新增 CTA 仅在有公开组时出现（动作真实），无组不渲染假动作 |
| 页脚 | 原页脚仅一行小字，无层级 | 发丝线分隔 + 等宽版本行 + 回到顶部 + 超大低对比字标水印（`aria-hidden`、底边裁切、无动画，hideBranding 时不渲染） |

## 未改（有意保留）

- 玻璃浮层边框+阴影并存：边框是玻璃边缘高光的一部分，阴影表达浮起高程，属材质而非双重高程声明。
- 暗色 `--text-3` 与语义色：实测达标，不为改而改。
- 自定义公开页：不强加 Hero 玻璃/CTA/水印之外的版式（页脚水印随 hideBranding 隐藏）。
