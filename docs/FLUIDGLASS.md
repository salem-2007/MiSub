# 流体玻璃流量卡（FluidTrafficCard）

手法借鉴 fluidglass-ui（github.com/csuyincs-creator/fluidglass-ui，
Apache License 2.0）的分层思路：宽卡玻璃底 + 透明 WebGL canvas + 内容保护
遮罩 + 噪点 + 边缘高光，流体不满铺（左侧内容区 alpha 低、右侧色团）。
**未复制其代码或 shader**，`src/components/glass/FluidTrafficCard.vue` 为
自有实现。2026-12-15 按其 SKILL.md/DESIGN_SYSTEM.md 规范复核精修：
canonical 几何 144px 高 / 30px 圆角、surface 0.08 玻璃底、blur 16px、
canvas scale 1.035 + blur 1.8px、噪点 0.075、左侧 30–40% 内容保护区
低 alpha、右侧双 plume 色团、WebGL alpha:true +
premultipliedAlpha:false + clearColor 透明。配色仍用中性色替代其默认
青色（简洁色决定优先）。其 skill 本体安装仍被执行风险检查拦截，
未复制进 ~/.agents/skills/，待用户在风险提示后再次明确同意。

- 用途：概览剩余流量卡、订阅源 inspector 流量/到期卡；订阅源列表行用静态
  CSS 迷你填充条（无 WebGL）。
- 比例：液面高度 = 剩余流量 / 总流量；剩余 ≤25% 警示色、≤10% 危险色
  （克制低饱和），其余中性 A #dfe3e6 / B #9aa3ab / C #2a2f33，
  intensity≈0.65、speed≈0.4，不用其默认青色光晕。
- 白底防塌灰：浅色模式流体拉深（C 色、alpha 0.62）跳过灰区，内容区有
  surface 渐隐 scrim，数字为 --text-1/--text-2，WCAG AA。
- 性能/降级：同屏 WebGL 表面与 LiquidGlass 试点合计 ≤2
  （`src/composables/webglBudget.js`）；移动端（<768）、
  prefers-reduced-motion/transparency、无 WebGL、省流量时静态 CSS 填充；
  DPR 封顶 1.5，离屏/隐藏标签暂停绘制，卸载释放 context。
