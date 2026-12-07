# DR: 会话用量页滚动 GPU 预算与渲染隔离策略

Status: implemented

## Problem

在会话用量页（`UsageView`）快速连续滚动时，核显（集成 GPU）占用可飙升至约 40%，主因并非单一元素，而是四类渲染管线开销同时叠加：

1. **巨型卡片非合成器过渡重栅格化**：`surface.module.css` 对所有 `.surface` 卡片（含 1200px 宽的 `.trendPanel`、`.latestPanel` 与展开后高达上千像素的 `ContextHealthCard`）启用 `transition: border-color 0.18s ease, box-shadow 0.18s ease` 及 `:hover` 模糊投影；滚动时鼠标扫过多张大卡片与表格行，持续触发多帧全卡片 Paint 与 Skia 纹理重栅格化。
2. **趋势图滚动掠过引发的级联风暴**：滚动经过 `TrendChart` 时会不断触发 `<rect>` 的 `onMouseEnter` 与 `<svg>` 的 `onMouseMove`，同步调用 `getBoundingClientRect()`、无缓存重算整张图的堆叠柱与样条路径，并通过提升到 `UsageView` 顶层的 `onActiveChange={setScrub}` 在全页零 `React.memo` 的情况下重渲染整页；同时 `.tooltip` 在 96% 不透明背景上仍叠加 `backdrop-filter: blur(10px)`，每帧触发离屏模糊。
3. **透明滚动层与高半径毛玻璃浮层**：`UsageView` `.root` 缺少不透明 `background` 与区块 `contain`，每帧需与底层背景及宿主叠加的底部 `.composerSeat` 做透明合成；`PeakCostPill`（hover 即开）使用宿主 `--dsw-menu-backdrop-filter`（`blur(40px) saturate(150%)`），且与 `CompactionTriggerLabel`、`DetailPopover` 一样在捕获阶段同步监听 `scroll` 并每帧调用 `getBoundingClientRect()` + `setCoords`。
4. **无关状态更新连带重绘静止大区块**：`UsageView` 顶层未对 `TokenMixCard`、趋势面板、`RequestPoolSections`、`ContextHealthCard` 做记忆化与回调/货币视图引用稳定。

## Decision

围绕“零多余毛玻璃、零大卡片非合成器 hover 动画、滚动不触发被动重渲染”四条约束落地以下改动：

- **滚动容器与卡片样式预算**（`src/client/surface.module.css`、`src/client/UsageView.module.css`、`src/client/ContextHealthCard.module.css`、`src/client/TrendChart.module.css`、`src/client/StatCard.module.css`）：
  - `.surface` 仅保留静息态顶部发丝高光与 `:hover` 的 `border-color` 过渡，移除 `:hover` 模糊投影变化与 `box-shadow` 过渡动画。
  - `UsageView` `.root` 显式声明 `background: var(--dsw-alias-bg-base)` 形成不透明滚动合成层，为 `.kpiBand`、`.trendPanel`、`.poolSection`、`.subagents` 与 `ContextHealthCard` `.card` 添加 `contain: layout style`。
  - 移除表格行（`.table tbody tr`）、模型行（`.modelRow`）、SVG 柱组/柱段（`.barGroup` / `.barSeg`）和 `.tokenMixSeg` 滤镜的 hover 过渡动画。
  - 移除 `TrendChart` `.tooltip` 的 `backdrop-filter: blur(10px)`，并将 `PeakCostPill` `.peakPopover` 改为与 `triggerPopover` 一致的不透明主题背景，移除 `backdrop-filter: var(--dsw-menu-backdrop-filter)`。
- **趋势图几何缓存、滚动静默与状态隔离**（`src/client/TrendChart.tsx`、`src/client/UsageView.tsx`）：
  - `TrendChart` 用 `React.memo` 包裹，并以 `useMemo` 将点集构建、堆叠柱分段、累计样条路径、峰谷背景带、命中区与 X 轴刻度全部缓存，彻底脱离 `active` 依赖；单次 hover 期间缓存 `svgRectRef`，避免每次 `mousemove` 强制回流。
  - `TrendChart` 监听 `{ capture: true, passive: true }` 的祖先 `scroll` 事件：一旦祖先滚动，立即清除非键盘焦点的 `active` 并在 120ms 静默窗内忽略滚动扫过触发的 `mouseEnter` / `mouseMove`。
  - 将趋势面板抽离为独立的 `memo` 组件 `SessionTrendPanel` 并将 `scrub` 状态迁入其内部，悬停图表不再重渲染 `UsageView` 其余区块；稳定化 `view`（`useMemo`）与传给 `TokenMixCard`、`RequestPoolSections`、`ContextHealthCard`（均以 `React.memo` 包裹）的回调引用。
- **浮层被动滚动收起与 rAF 节流**（`src/client/StatCard.tsx`、`src/client/ContextHealthCard.tsx`、`src/client/ContextCompositionBreakdown.tsx`、`src/client/RequestPool.tsx`）：
  - `PeakCostPill`、`CompactionTriggerLabel`、`DetailPopover` 的全局 `scroll` 监听统一改为 `{ capture: true, passive: true }`，忽略浮层自身内部滚动；非 `pinned` / 非 `focused` 的 hover 浮层在外部滚动开始时立即关闭，`pinned` 或详情浮层通过 `requestAnimationFrame` 节流重定位且在坐标变化小于 `0.5px` 时跳过 `setCoords`。
  - 内层列表滚动回调先判断 `classList.contains` 再写入 `.scrolling`，减少逐帧 DOM 属性写操作。

## Alternatives considered

- **在滚动期间给 `.root *` 动态切换 `pointer-events: none`** —— 虽能粗暴屏蔽一切 hover，但动态切通配选择器会在起停滚动时触发整棵 DOM 树的全量 Recalculate Style，还会破坏内层可滚表格（`.poolTableWrap` / `.subagentsWrap`）的滚轮接管；从源头消除昂贵过渡、对 `TrendChart` 使用零 DOM 写入的时间戳静默窗更干净可靠。
- **给 `PeakCostPill` 与 `CompactionTriggerLabel` 增加 hover 打开延迟（如 120ms）** —— 会改变既有的即时悬停交互体验并打破现有同步 hover 单测契约；改为保留即时悬停并在外部滚动开始时立即关闭非 pinned 浮层，既维持静止时的即指即看，又彻底消除滚动追帧回流。
- **保留 `.peakPopover` 的 40px `backdrop-filter` 仅在滚动时临时关闭毛玻璃** —— 切换 `backdrop-filter` 会引发合成层重建闪烁，且 `.triggerPopover` 已验证不透明主题背景在亮暗双主题下同样清晰融洽；直接统一为不透明背景收益最稳。

## Consequences

- **所得**：消除快速滚动时的大面积 `box-shadow` 重栅格化、SVG 批量透明度过渡、40px/10px 实时毛玻璃重采样与图表 hover 引起的整页 React 重渲染，显著压低集成 GPU 占用与主线程滚动抖动；滚动不透明层与 `contain: layout style` 为后续复杂模块划清绘制边界。
- **代价**：`.surface` 卡片悬停时不再呈现微弱的 3% 外扩阴影抬升（仅保留边框提亮）；`PeakCostPill` 浮层不再具有 40px 透底毛玻璃效果；快速滚动刚停下的 120ms 内掠过 `TrendChart` 需轻微移动鼠标重新激活 tooltip。
- **约束**：新增面向 `UsageView` 的全宽容器卡片与悬停浮层时，禁止引入 `box-shadow` 过渡动画或覆于滚动区域上的 `backdrop-filter`，且交互式局部态不得抬升至 `UsageView` 顶层。
