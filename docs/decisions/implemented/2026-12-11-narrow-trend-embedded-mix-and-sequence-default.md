# DR: 会话趋势默认请求序、窄宽下沉联动四桶进度条与单点直切控件

Status: implemented

## Problem

在会话用量视图（`src/client/UsageView.tsx`）中，趋势模块此前存在三处交互与布局缺陷：

1. **默认横轴为时间而非请求序**：对话分析主要关注每次请求及其顺序起伏，时间分桶在长间隔或稀疏请求时会产生空隙与跨请求混桶，进入页面后往往需要手动点选「请求序」。
2. **窄容器下（右侧栏停靠或双侧栏同时展开压迫主栏）悬浮 Tooltip 几何退避失效**：[趋势图](../implemented/2026-12-02-trend-chart-stacked-bars-and-session-model-band.md) 的 HTML 浮层宽度为 `204px–260px`（典型渲染约 `225px`），高约 `240px`。由中心柱单侧退避条件 `svgWidth / 2 - 2 - 12 - tipWidth >= 4`（即 `svgWidth >= 2 * (tipWidth + 18) ≈ 486px`，加上 `.rootInner` 与 `.trendPanel` 共 `54px` 水平内边距后容器约 `540px`）可知，一旦面板宽度跌破 `540px`，中心柱左右两侧均放不下浮层，夹紧逻辑会将其拉回画布正上方，几乎完全遮挡柱状图、X 轴及下方模型行。
3. **窄容器下四组顶部分段胶囊多次折行且与顶部四桶条重复**：`< 540px` 时，趋势卡头部 4 组开关折成两行占高胶囊，同时顶部 `TokenMixCard` 在折叠后占用一整条高度却与悬浮详卡展示相同四桶明细。

## Decision

保持宽屏（`>= 540px`）布局与左右退避浮层完全不变，仅在默认轴向与 `< 540px` 窄容器下做以下收敛：

1. **会话视图默认启用请求序（`src/client/UsageView.tsx`、`src/client/usage-dock.ts`）**：
   - 将 `UsageView` 本地初始化与 `createDefaultViewState` 中的 `chartAxis` 默认值由 `'time'` 改为 `'sequence'`；当会话缺少 `requestSequence` 时，由现有 `effectiveAxis` 自动回退 `'time'`。
2. **基于 `540px` 几何临界点的窄宽响应式分流（`src/client/UsageView.tsx`、`src/client/UsageView.module.css`）**：
   - `UsageView` 通过 `ResizeObserver` 测量根容器宽度（仅在实测宽度 `> 0 && < 540` 时切入窄宽态，未挂载或 `>= 540px` 保持原样）。
   - **四桶总进度条下沉并随 Hover/锁定实时联动**：`< 540px` 时顶部 `kpiBand` 不再单独渲染 `TokenMixCard`，改为在 `SessionTrendPanel` 图表正下方嵌入唯一的 `TokenMixCard`（`embedded` 模式）。未悬停时展示会话四桶总构成（保留单击显隐、双击隔离筛选）；悬停或点击锁定柱子时，四色占比条、四桶数值/占比、顶部单行省略摘要（含「已锁定 ×」解锁按钮）实时切换为该柱子的拆解。为消除鼠标快速扫动时「有事件/无事件」柱子交替引起的高度跳动闪烁，标题头严格锁定单行不折行，且只要当前图表数据源存在任何事件（失败、压缩、旁路、峰谷或体检提醒），底部事件条即常驻固定 `20px` 单行横排胶囊槽位（未悬停显示会话事件摘要、无事件柱显示淡色常规提示），仅在主动点击锁定且事件超过一条时才换行展开。
   - **顶栏单行折行微标（2B）**：`< 540px` 时保留控件在图表上方，将其从 4 组大胶囊收敛为 `.chartHead` 内的紧凑第二行 `.chartHeadControlsNarrow`，将「请求序/时间」「Token/费用」「分时/累计」合并为带 `⇄` 标识的单点直切按钮，配合精简版 `旁路 (N)` 开关。
3. **`TrendChart` 窄宽外部检视协议（`src/client/TrendChart.tsx`、`src/client/TrendChart.module.css`）**：
   - 新增 `externalTooltip`、`clearPinToken` 与 `onActivePointChange` 接口。启用 `externalTooltip` 时隐藏图内 `.tooltip` 大卡片，仅在活跃柱顶渲染紧凑 SVG 数值微标（`data-active-pill`），并支持点击 / `Enter` / `Space` 锁定柱子、`Escape` 或外部 `clearPinToken` 解锁；同时复用导出的 `formatMetricValue`、`auxKindLabel`、`formatAuxBreakdown` 与 `hitRatePct` 避免逻辑重复。

## Alternatives considered

- **在窄容器下保留 `TokenMixCard` 在顶部，另在图下新增独立的 1A 检视条** —— 输在信息重复且多占一块固定垂直空间；下沉复用 [四桶费用与筛选卡](../implemented/2026-12-04-token-mix-cost-mode-bucket-split.md) 既消除重复又让顶部 6 卡区更紧凑。
- **使用 `MenuSelect` 下拉替换窄屏分段胶囊** —— 二选一选项点选需展开再点击（两步操作），不如单点直切芯片快且视觉轻量。
- **全局或 `640px` 以上也禁用图内浮层** —— `>= 540px` 时画布足够浮层在指针左/右灵活退避，改变宽屏体验收益小且违背「仅处理宽度缩窄」原则。
- **在图表下方外侧叠加扁平浮层（X 轴正下方）** —— 悬停时会遮住下方模型行且卡片随鼠标左右跳动，不如嵌入式总进度条稳定。

## Consequences

- **所得**：会话趋势默认即按请求序展示，窄栏与双侧栏压迫场景下柱状图 100% 不被悬浮窗挡住，四色总进度条实时随指针呼吸变化，且减少了一次页面纵深占用；宽屏与独立大屏（`OverviewBoard`）零回归。
- **代价**：`UsageView` 依赖 `ResizeObserver` 在 `< 540px` 触发单次布局模式切换（jsdom 无真实宽度时默认保持宽屏分支以兼容既有视图与跨停靠测试）；维护 `TokenMixCard` 时需同步照看 `embedded` 下的点位实时数据与全局汇总两套数据源。
