# LiquidGlass-Vue 评估与取舍

评估对象：TuDouPn/LiquidGlass-Vue（github.com/TuDouPn/LiquidGlass-Vue），npm 包
`@thegw/liquidglass-vue`，文档站 shenduzhiyou.com。评估日期 2026-12-15。

## 核实结果

| 项 | 结果 |
|---|---|
| 许可证 | MIT（仓库 LICENSE 与 npm 元数据一致）；其上游 Liquid Glass UI（Bilal Abdullah Gürşen）版权声明随包保留（LICENSE.upstream） |
| 版本 | npm 最新 0.5.3；仓库创建于 2026-12-10，评估时约 5 天、84 stars、35 commits、7 releases，维护活跃但非常年轻 |
| Vue 兼容 | peerDependencies `vue: ^3.5.0`，本项目 Vue 3.5.18 满足 |
| 包体积 | npm unpacked 约 1.0 MB；依赖 `@ui-sdk/vue` 与 `@ui-sdk/core`（均为 0.1.0-beta.13） |
| 渲染 | 背景折射依赖 WebGL2，`GlassCard` 的 `live` 属性可持续采样动态背景；无 WebGL2 时 CSS 磨砂降级；扫幕转场依赖 View Transition API，`sweepPage()` 返回 false 时可走原逻辑 |
| 组件 | 21 个（GlassButton/Card/Tabs/Input/Switch/Dialog/Toaster 等）+ 实验性 `getGlassEngine` 共享引擎 API |

## 更新（2026-12-15）：用户同意后已引入局部试点

`@thegw/liquidglass-vue@0.5.3` 已装为项目依赖，经懒加载包装组件
`src/components/glass/LiveGlassCard.vue` 试点两处：登录面板外层、公开页默认
布局 Hero（自定义公开页不强加）。仅当桌面宽度 ≥768、无
`prefers-reduced-motion`/`prefers-reduced-transparency`、WebGL2 可用、非省流量
时才 dynamic import 引擎 JS 与 `style.css` 并渲染 `GlassCard live`；同屏至多
1 个 WebGL 表面（模块级占用）；其余情况渲染现有玻璃 fallback，slot 内容不变。
构建分包（2026-12-15 实测）：`liquidglass-vue-*.js` 788.77 kB（gzip
266.90 kB）+ `liquidglass-vue-*.css` 83.86 kB，均为独立懒加载 chunk，
`dist/index.html` 只预加载 index/vue/pinia/router，不进首屏主包。
版权声明保留：LiquidGlass-Vue © TuDouPn，MIT License；其上游 Liquid Glass
UI © Bilal Abdullah Gürşen，MIT License（随包 LICENSE.upstream）。

## 此前决定（评估时）：不引入该包，借鉴思路强化现有材质

原因：

1. **执行风险检查未通过**：安装该包时工具链的安全检查拦截了其内容，按安全规则不能在未获用户明确同意的情况下运行/导入/构建其代码。这是本轮不引入的直接原因，与包本身质量无关。
2. **成熟度**：项目仅数天历史、依赖 beta 版 SDK，全站替换的回归面（弹窗、表单、toast 的焦点管理与无障碍）远大于收益。
3. **体积与性能预算**：约 1 MB unpacked 对 Cloudflare Pages 首屏不友好；WebGL 折射若无节制铺到侧栏/顶栏/列表，会突破现有「同屏玻璃层上限、移动端降模糊」的性能预算。

借鉴并已落地的思路（自有实现，不含其代码）：

- **动态背景 + 玻璃采样**：页面背景改为慢速低饱和光晕漂移（`body::before`，只动 transform/opacity），现有三档玻璃的 `backdrop-filter: blur+saturate` 实时透出流动背景，效果上等价于其 `live` 采样的观感，但零 WebGL 上下文。
- **边缘色散高光**：玻璃边缘增加极淡的冷色内描边模拟色散（见 `src/styles/glass.css` 的 `--glass-edge`），明暗各一套，`prefers-contrast` 下关闭。
- **弹簧按压**：现有 GlassButton 已有 scale + 弹簧曲线，保持不变。
- **降级阶梯不变**：无 backdrop-filter 实色 → Safari/Firefox 磨砂 → Chromium SVG feDisplacementMap 折射（useGlass，仅顶栏/主按钮/弹窗）；`prefers-reduced-motion/transparency` 全部静止/实色。

后续若用户同意引入，建议局部试点：仅登录面板与公开页 Hero 用 `GlassCard live`（同屏至多 1 个 WebGL 表面），懒加载分包，移动端与 reduced-motion 时不加载引擎；试点通过再评估顶栏/侧栏。

## 版权声明

LiquidGlass-Vue © TuDouPn，MIT License；其上游 Liquid Glass UI © Bilal Abdullah
Gürşen，MIT License。试点引入后随包保留上述声明，包装组件文件头亦注明出处。
