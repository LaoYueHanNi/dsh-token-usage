# DR: 会话用量页首屏消除闪屏（快照复用 + 结构连续占位 + 图表稳高）

Status: implemented

## Problem

在宿主中切到会话内的「用量」页签（`src/client/UsageView.tsx`）时，视图组件会重新挂载并发起首个 `/token-usage/stats` 请求。此前实现会造成明显闪屏，拆解后来自四类互相独立的根因：

1. **挂载即丢快照，往返切页重复白屏**：`recentRef` 仅存活于组件实例生命周期内。用户在同一个会话里从「对话 ↔ 用量」来回切换时，重新挂载仍要退回 `loading` 分支重走首屏。
2. **加载态与就绪态是两套不连续的 DOM 树**：`summaryState.status === 'loading'` 分支只渲染顶部范围开关和一行「加载中…」，数据返回后整页仪表盘一次性顶出，页面高度、视觉密度与滚动位置同时跳变。
3. **动态与条件区块导致静态骨架猜不准形状**：模型带在单模型会话走单行 `.modelSingleRow`、多模型走「标题 + 占比条 + 列表」；请求池历史行数在 0–19 间波动；大量普通会话没有子会话；`PricingStatus`、未定价告警、`.empty`、`.note`、`PeakCostPill` 与 Beta 的 `ContextHealthCard` 均按条件出现。独立静态骨架与真实高度不符，只能把「白屏闪」变成「灰屏闪」。
4. **`TrendChart` 自身存在独立的首帧高度跳变**（与加载占位无关）：`TrendChart` 的 `width` 初始状态为 `WIDTH = 800`（`src/client/TrendChart.tsx`），`<svg>` 只写 `viewBox="0 0 ${width} ${height}"` 且 `.chart` CSS 为 `width: 100%; height: auto`（`src/client/TrendChart.module.css`）。在 1200px 宽面板里，传入 `height={172}` 时首帧按 `800:172` 等比拉高至约 `258px`，待 `ResizeObserver` 回调测出真实宽度后才塌回 `172px`（主列大屏 `height={190}` 存在同类 `285px → 190px` 跳变）。

## Decision

按「图表稳高 + 同会话快照复用 + 无快照结构连续轻占位」三层协同消除闪屏：

1. **`TrendChart` 显式锁定渲染高度并在首绘前同步量宽（`src/client/TrendChart.tsx`、`src/client/TrendChart.module.css`）**：
   - 移除 `.chart` 上的 `height: auto`，直接为 `<svg>` 绑定 `height={height}` 属性与内联 `style={{ height: \`${height}px\` }}`，确保任意容器宽度下首帧渲染高度即锁定为传入的 `height`（会话页 `172px`、默认与大屏 `190px`）。
   - 在 `useLayoutEffect` 中同步读取 `svgRef.current.getBoundingClientRect().width`（当 `> 0` 时在浏览器首帧绘制前把 `viewBox` 宽度对齐到容器真实像素），同时继续挂接 `ResizeObserver` 跟踪后续尺寸变化；在 jsdom 或无真实布局宽度环境（测量宽度为 `0` 或缺少 `ResizeObserver`）下安全回退到 `WIDTH = 800`，保持默认 `preserveAspectRatio` 不拉伸变形且完整保留所有 DOM 选择器与悬停坐标映射。
2. **轻量模块级会话快照缓存（`src/client/usage-view-cache.ts`、`src/client/UsageView.tsx`）**：
   - 维护容量上限为 `32` 条（`USAGE_VIEW_CACHE_MAX_ENTRIES`）的模块级内存 LRU 缓存，键为 `${focusId}|${scope}`，值为 `{ summary, fetchedAt }`。
   - 挂载或切换 `(focusId, scope)` 命中缓存时，首帧直接同步渲染缓存快照，不进入占位态，同时后台照常发起 `/token-usage/stats` 静默刷新；刷新成功更新界面与缓存；若后台刷新失败，沿用既有 `staleAt`（使用 `cached.fetchedAt`）诚实提示数据截止时间（无 `requestDetails` 时在顶部兜底展示 `pool.stale`）。
   - 用户点击错误页「重试」时清理当前条目。定价关联、定价表或费用排除供应商变更时，[事件发布端](../../../src/client/pricing-associations.ts) 同步清空全部摘要缓存，然后广播原事件。挂载中的视图通过 `usePricingAssociationRefresh` 刷新当前查询，变更前发出的请求结果不能写回已失效的缓存。`clearUsageViewCache()` 也用于测试隔离。
   - 同 `scopeKey` 的后台刷新保留 `silentAfterFirst: true` 静默更新不闪烁；跨 `scopeKey`（切换至另一会话或另一范围）且目标无缓存命中时，经 `useAsyncResource(..., { resetOnScopeChange: true })` 同步切入稳高轻占位（绝不回退渲染上一会话/旧范围的 `liveReadySummary`），目标命中 LRU 缓存时依然瞬间呈现缓存零闪烁；新范围首次失败显式落入 `error` 态。
3. **真正无快照时的「结构连续 + 首视口稳高」轻占位（`src/client/UsageView.tsx`、`src/client/UsageView.module.css`、`src/client/RequestPool.tsx`）**：
   - 仅当当前既无实时/过渡快照也无缓存命中且处于 `loading` 时，在 `UsageView` 内渲染同构轻占位（不修改 `StatCard`、`OverviewBoard` 等既有组件接口）：
     - 顶部 `<header>` 范围开关立即可点击；
     - 首视口必显区与就绪态同构同高：`.kpiBand` 复用 6 卡网格（`.skelCard` 锁定 15px 标签盒 + 20px 数值盒）与右侧 `.tokenMixCard` 占位框；`.trendPanel` 渲染头部占位、显式锁定 `172px` 的 `.skelChartStage`（含 3 条参考网格线）以及单行 `.modelSingleRow` 高度的模型带占位；
     - 折页下方严格克制留白：请求池只占位标题行与单张 `.latestPanel` 轻卡（不猜测历史表行数），子会话区只保留标题与单行 `.skelSubagentRow`；所有条件区块（`PricingStatus`、未定价告警、`.empty`、`.note`、`PeakCostPill`、`ContextHealthCard`）均不做占位。
   - 占位视觉条（`.skelBar` 与 `.skelChartGridLine`）在 `prefers-reduced-motion: no-preference` 下设置 `110ms` 延迟显现，避免本地快请求一帧闪灰；数据到达后由 `.revealFade` 执行 `150ms` `opacity` 淡入（0 请求空会话平滑淡切至 `.empty`），同时通过 `RequestPoolSections` 的可选 `revealFade` 开关搭配 `.latestPanelStatic` 跳过该次 `.latestPanel` 自身的 `pool-arrive` 动画，避免双层透明度动效叠加。
   - `@media (prefers-reduced-motion: reduce)` 下关闭全部 shimmer 与淡入动画，仅静态呈现与直接切换。

## Alternatives considered

- **由刷新订阅者清理缓存** —— 模块级快照跨卸载存活，计价变更时如果没有页面或胶囊挂载，旧摘要会留到下次进入时继续用于首帧。
- **独立静态骨架 DOM 树（此前试做并丢弃）** —— 页面包含多个数据驱动高度与条件区块，骨架形状只能靠猜；加载态与就绪态两棵不同 DOM 树切换时整棵卸载重挂，实机验证只是把「白屏闪」换成「灰屏闪」。
- **将请求池历史表与子会话表一律改为固定可视高度加内部滚动** —— 大多数普通会话没有子会话或只有少量请求，常驻高盒子会在页面底部留下大片空框，破坏紧凑密度；首视口稳高 + 折页下方轻占位更符合真实数据分布。
- **关闭 `silentAfterFirst`，每次刷新或范围切换都显示占位** —— 每次切换「本会话 / 含子会话」或轮询刷新都会丢失眼前数据并经历一次重排。
- **只在数据到达后加淡入、首屏仍留「加载中…」** —— 首次进入会话时首屏仍是整片空白加一行文字，布局跳变与空洞感未解决。
- **修改 `StatCard` / `TokenMixCard` 增加 `loading` prop** —— 需要把占位分支扩散到 `OverviewBoard` 与设置页共享的原语中，增加回归面；把占位结构收敛在 `UsageView` 内（仅在 `RequestPoolSections` 留一个可选 `revealFade` 标志）能完全隔离 `OverviewBoard` 与设置页复用路径。
- **顺带改造主列大屏 / 设置页（`TokenUsageSection`）的 `silentAfterFirst: false` 回退** —— 两处入口的筛选与错误语义不同，拆开控制改动面，但本次对 `TrendChart` 的首帧稳高修复自动惠及两处。

## Consequences

- 代价：模块级缓存常驻最多 32 条会话摘要。新增跨视图计价操作时，提交端需发布计价变更，摘要请求在写入前核对发起时的计价修订号。`RequestPoolSections` 通过可选的 `revealFade` 参数（默认 `false`）协调首屏淡入与增量到达动效。
- 换来：任意面板宽度下 `TrendChart` 首帧高度恒等于目标 `height`；同会话往返切页零空白等待且刷新失败诚实提示 `staleAt`；首次无缓存进入会话时首视口布局高度从第 0ms 即与就绪态对齐、快请求不闪灰条、慢请求平滑显现并兼容降动效。
