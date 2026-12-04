# DR: 费用模式下四桶占比与趋势图按费用分桶并保持可筛选

Status: implemented

## Problem

在会话用量页（`src/client/UsageView.tsx`）中，顶部总览带右侧的 `TokenMixCard`（见[超薄单行总览带](2026-12-03-usage-view-bento-kpi-and-token-mix.md)）在 token 模式下是「四色堆叠占比条 + 四个可点选 chips」的一体化筛选器：单击显隐、双击隔离、点「重置」恢复，下方 `TrendChart` 的堆叠柱 / 累计面积带与 Y 轴随之重算（`hiddenBuckets`）。但在接入按桶费用前，切到费用模式后存在两处交互分裂：

- `UsageView` 的 `TokenMixCard` 整体进入禁用态，条变灰、chips 不可点，右上角只剩一个「费用模式」静音标记（见[行高冻结与标记过渡](2026-12-04-token-mix-cost-mode-hint-stable-row.md)）；
- 主列大屏 / 设置页（`src/client/OverviewBoard.tsx`）在费用模式下直接隐藏 `<BucketLegend>`，`hiddenBuckets` 同样失效。

这与用户切到费用模式时的核心诉求相反：费用是最需要按构成拆解分析的维度——用户需要看到输入、输出、缓存读、缓存写分别花了多少钱，并能关掉某类桶后观察剩余桶的费用走势。根本缺口在于服务端此前只产出标量费用（`costOf`），且趋势图在费用分支退化为单标量 `point.cost`。

## Decision

让费用模式与 token 模式共享同一套「四桶占比 + 图例筛选 + 趋势图堆叠」交互与数据结构：

1. **服务端同源按桶计价**：
   - `src/pricing.ts` 提供 `costBucketsOf(totals, prices): BucketCosts`（`inputCost`、`outputCost`、`cacheReadCost`、`cacheWriteCost`），并由 `costOf` 直接对其四项求和，确保两条路径零口径偏差。
   - `src/stats.ts` 在三条计费路径同步累计四桶费用：`attachCosts` 遍历 `rateRows` 累计全局 `bucketCosts` 与每日 `byDay` 分桶费用；`byHour` 计费循环同步产出小时级四桶费用；`requestSeriesSplitOf` 在每条 `RequestPoint` 结算 `resolveRate` 时写入四桶费用。未定价模型四桶费用恒为 0；非 `costState === 'ready'` 时不下发分桶费用字段。磁盘 `usage-*.jsonl` 与 rollup 保持 token-only 不变。
2. **wire 与聚合链路透传**：
   - `src/wire.ts` 为 `CostedSummary` 扩展可选 `bucketCosts?: BucketCosts`，为 `UsageDayRow`、`UsageHourRow`、`RequestPoint` 扩展可选四桶费用字段。
   - `src/trend-bucket.ts`、`src/client/day.ts` 与 `src/client/trend-chart/points.ts` 在 `bucketSeries`、`pointsOfBuckets`、`sequenceSeries`、`daySeries`、`hourSeries`、`buildChartPoints`、`cumulateSeries` 中同步搬运和累加四桶费用，保证 `requestSeries`、`requestSequence` 及拆分 aux 后的 `mainRequestSeries`、`mainRequestSequence` 完整保留字段；`src/stats-route.ts` 的 `slimSessionPayload` 在 `fields === 'session'` 显式字段白名单中透传 `bucketCosts`（`fields === 'chip'` 保持精简不带）。
3. **占比卡与大屏图例在费用模式下可交互**：
   - `UsageView` 的 `TokenMixCard` 在费用模式且 `summary.bucketCosts` 存在时保持可交互：占比条按四桶费用占比分段，chips 展示各桶格式化费用与费用占比，单击显隐 / 双击隔离 / 「重置」与 token 模式一致，槽位在无隐藏桶时保持收起。若全范围均为未定价模型（`totalCost === 0` 且四桶费用均为 0），占比条为空态、各桶展示格式化 0 与 `0%`，不触发除零。
   - `OverviewBoard` 在费用模式且存在四桶费用时显示 `<BucketLegend>` 与 `TrendChart` 的 `hiddenBuckets` 联动；`BucketLegend` 本身支持按需展示四桶费用或保持紧凑芯片。
4. **趋势图费用视图四桶堆叠与筛选**：
   - `src/client/trend-chart/points.ts` 新增与 `hasBucketBreakdown` / `activeTokensOf` 对称的 `hasCostBreakdown` 与 `activeCostOf(point, hiddenBuckets)`，供 `pointValueOf`、Y 轴刻度、平均线、悬停回调与顶部默认 `scrubText` 使用。
   - 区间模式（`interval`）费用柱由 `stackedBarSegments` 按 `STACK_BUCKET_ORDER` 堆叠绘制四桶费用并复用四桶配色类；累计模式（`cumulative`）同步开放 `useStackedCumulative` 四桶堆叠面积带；Tooltip 四桶明细行在费用模式展示各桶格式化费用与费用占比（隐藏桶置灰），底部合计与筛选后的有效费用一致。
5. **峰谷分工与老 payload 兼容回退**：
   - 启用四桶费用堆叠时，`splitPeakCost` 两段柱体着色及其底栏 `costPeak` / `costOffPeak` 图例退场，避免与四桶配色冲突；峰谷信息继续由时间轴 `peakBands` 底色带、总览 `PeakCostPill` 与悬停 Tooltip 底部 `tipPeakRow` 承接。
   - 面对缺少四桶费用字段的老 payload，`TokenMixCard` 回退到禁用 + 「费用模式」标记态，`OverviewBoard` 回退隐藏图例，`TrendChart` 回退单色或峰谷两段费用柱。

## Alternatives considered

- **前端用 `summary.pricing` 自己乘各桶 token** —— 输在算不准：`resolveRate` 依赖每条记录的时间戳与 `contextTokens` 才能穿过 `timeRule → contextTier → dailySlot`，前端缺乏逐条上下文与命中记录，算出的四桶之和会与权威 `totalCost` 产生可见偏差。
- **只在 `UsageView` 解禁 `TokenMixCard`，不改 `TrendChart` 与 `OverviewBoard`** —— 输在交互失信：chips 可点但柱图与 Y 轴毫无变化，且会话页与大屏对同一套 `TrendChart` 行为分裂。
- **费用模式下保留 `splitPeakCost` 峰谷两段柱，并在图表头部增加「按桶 / 按峰谷」二级切换开关** —— 输在控件过载：图表头部已有「含旁路 / 横轴 / 口径 / 模式」四组控件，再叠第五组会挤爆窄屏布局；峰谷底色带、`PeakCostPill` 与 Tooltip 峰谷拆解已能清晰回答「何时更贵」。
- **费用模式下 chips 只做只读展示不做筛选** —— 输在破坏心智模型：「占比条 + chips = 筛选器」是 `TokenMixCard` 的核心价值，切度量后降级为静态图例会让交互预期断裂。
- **维持禁用 + 「费用模式」标记的现状** —— 输在功能残缺：虽然零 payload 增量，但费用构成无法在最需要分析成本的界面拆解与筛选。

## Consequences

- 代价：`byDay`、`byHour`、`requestSeries`、`requestSequence`（及 `main*` 变体）在 `costState === 'ready'` 时每点多出 4 个费用数值字段，需要同步维护跨端类型、分桶聚合与回退兼容性测试；在无时间轴的「请求序」视图下，单柱是否命中峰时主要依赖悬停 Tooltip 与总览 `PeakCostPill`；混用已定价与未定价模型时，四桶费用仅反映已定价模型（依赖 `unpriced.warning` 提示用户）。
- 换来：token 与费用两种度量拥有完全一致的四桶占比、筛选交互与趋势图堆叠体验，服务端与客户端各口径在浮点误差内严格自洽，同时对老宿主与老快照保持零异常向下兼容。
