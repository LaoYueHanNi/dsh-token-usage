# DR: 收口图片压缩台账可视化与上下文缓存异常主动轻提醒

Status: implemented

## Problem

插件已具备两套成熟的数据与状态底座，但闭环尚未收齐：

1. `image-compressions.jsonl` 已按 `sessionId` / `turn` / `step` / `source` / `savedBytes` / `kind: 'compressed' | 'reused'` 落盘，但前端仅露出对话过程行与输入栏胶囊，单会话趋势图无法定位首次压缩锚点，全局「上下文体检」也看不到累计节省上传带宽、复用比与 `user` / `tool` 来源拆分。
2. [src/alerts.ts](../../../src/alerts.ts) 的 `AlertsLedgerStore` 已实现 `localStorage` 跨日去重、多标签合并与「今日静音」，但只覆盖峰谷切换与消费预算，尚未覆盖长会话中常见的连续前缀缓存命中率雪崩。

同时需明确维持既有边界：配额提醒暂缓以保持 `src/quota/*` 零耦合；中转站自定义余额端点提案 [2026-12-05-custom-quota-endpoints.md](../proposed/2026-12-05-custom-quota-endpoints.md) 保持 `proposed` 不动。

## Decision

1. **图片压缩台账接入单会话趋势图与全局「上下文体检」**
   - 在 [image-compression-log.ts](../../../src/context-health/image-compression-log.ts) 新增纯函数 `attachImageCompressionsToRequestPoints`（仅挂载 `kind === 'compressed'` 首次压缩记录，按时间戳匹配主请求点并与既有主动压缩提醒对齐逻辑同构，按 `attachmentId` 去重）与 `buildGlobalImageCompressionOverview`（支持日期、模型与项目过滤，拆分首次节省 `firstSavedBytes`、复用节省 `reusedSavedBytes`、累计总节省 `totalSavedBytes`、复用比 `reuseRatio` 与 `user` / `tool` 来源统计）。
   - 通过 `ContextHealthProvider` 的可选方法 `getSessionImageCompressions` / `getGlobalImageCompressionOverview` 单向桥接至主服务与 `/token-usage/stats`；其中单会话锚点**不受 `contextHealthEnabled` 开关限制**（保持图片压缩独立开关语义），全局卡片挂于 `GlobalContextHealthOverview.imageCompressions` 并在 `compact` 模式下无数据时自动隐藏。
   - 在 [trend-bucket.ts](../../../src/trend-bucket.ts)、[points.ts](../../../src/client/trend-chart/points.ts) 与 [TrendChart.tsx](../../../src/client/TrendChart.tsx) 透传并渲染底部青绿色倒三角锚点、Tooltip 详情（含 `turn/step`、来源与节省字节）及图例；在 [GlobalContextHealthPanel.tsx](../../../src/client/GlobalContextHealthPanel.tsx) 复用 `formatCompactBytes` 与 `HoverHint` 新增「图片压缩节省」卡片，与「工具 / MCP 重读量排行」组成 50% / 50% 对称双列布局（对齐上方行中缝），展示累计节省上传流量（含首次/复用拆分）、缓存复用率与来源占比并附 `?` 用途说明。

2. **主动轻提醒扩展至「上下文缓存异常」（`contextAnomaly`）**
   - 在 [alerts.ts](../../../src/alerts.ts) 将静音分类提取为 `PROACTIVE_ALERT_CATEGORIES = ['peak', 'budget', 'context']`，并在 `AlertsConfig` 增量新增可选 `contextAnomaly: { enabled: boolean }`（默认 `true`，老配置向下兼容）。
   - 新增纯函数 `evaluateCacheCollapseAlert`，被动搭便车消费 `SessionDetailStatsPayload` 中 `mainRequestSequence` / `requestSequence`（零新增请求、零后台定时器）。通过严格前置过滤避免误报：跳过旁路与失败请求、单轮 `promptTokens < 16_000`、窗口内切模型/发生压缩/首次压图以及冷启动会话；仅在同模型连续 3 轮满足「相对基线（≥ 50%）骤降至 ≤ 25% 且跌幅 ≥ 35%」或「每轮均 ≤ 15%」时触发，并按连续异常段起始时间戳作为去重锚点（跨日 `cycleKey` 沿用自动淘汰）。
   - 在 [proactive-alerts-controller.ts](../../../src/client/proactive-alerts-controller.ts)、[proactive-alert-copy.ts](../../../src/client/proactive-alert-copy.ts)、[TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 与 [card-form.ts](../../../src/client/card-form.ts) 补齐调度、两行极简文案、跳转打开用量面板动作与设置开关。

## Alternatives considered

- **通过 `turn` / `step` 直接 join 趋势图请求点** —— `UsageRecord` 与 `RequestPoint` 均未持久化 `turn` / `step`；改用与 `advisory-log.ts` 同构的时间戳锚点对齐并把 `turn/step` 保留在标记元数据与 Tooltip 中，零迁移成本且兼容历史记录。
- **本次一并接入订阅配额提醒（`src/quota/*`）** —— 会打破 [2026-12-18-proactive-alerts.md](2026-12-18-proactive-alerts.md) 的配额零耦合约定且配额概览目前为按需拉取；按优先级暂缓，待后续需要时再以被动搭便车方式单列评估。
- **本次一并改造中转站余额查询** —— 声明式方案与轻量适配器方案均无紧急用户诉求，维持 [2026-12-05-custom-quota-endpoints.md](../proposed/2026-12-05-custom-quota-endpoints.md) 为 `proposed` 状态。

## Consequences

- 代价：`alerts.contextAnomaly` 增加一项可选配置校验与双语文案；趋势图底部标记栏新增一种事件类型（青绿色倒三角）；当未开启 `contextHealthEnabled` 时，全局「上下文体检」页签仍不展示图片压缩汇总卡片（仅单会话趋势图展示首次压图锚点）。
- 换来：复用既有 `image-compressions.jsonl`、`AlertsLedgerStore` 与 `TrendChart` 底座完成高性价比闭环，零新增磁盘文件、零新增轮询请求、零常驻定时器。
