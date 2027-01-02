# DR: 将 cacheSavedCost 上浮至主聚合层并全链路透出

Status: implemented

## Problem

此前「缓存节省金额」（`cacheSavedCost`）仅在账单分享（`src/bill-share.ts`）与年度报告（`src/annual-report.ts`）两个独立后处理模块内各自扫描原始记录重算，主统计聚合（`attachCosts`）、总览看板、单会话胶囊面板、CSV 导出及 Agent 统计工具均缺少统一口径的缓存节省数据，用户只能在分享图或年报中看到缓存的实际经济回报。

## Decision

在 `src/stats.ts` 的 `attachCosts` 主循环中统一计算并累加 `cacheSavedCost`，并作为可选末尾字段透出到 `CostedSummary`、`UsageDayRow`、`CostedModelRow`、`CostedProviderRow` 及 `SessionChipStatsPayload`（`SessionDetailStatsPayload` 继承之）：

- **计算口径**：与 `src/bill-share.ts` / `src/annual-report.ts` 保持一致。对每条非排除计费渠道、`costState === 'ready'` 且命中定价规则的 `rateRow`，仅当 `cacheReadTokens > 0`、`cacheReadPerMillion !== undefined`、`inputPerMillion > cacheReadPerMillion` 且 `multiplier > 0` 时累加 `(cacheReadTokens * (inputPerMillion - cacheReadPerMillion) / 1_000_000) * multiplier`。
- **不虚报约束**：`costState !== 'ready'`、排除计费渠道、或节省额为 `0` 时不透出该可选字段；客户端解码器（`src/client/stats-client.ts`）以可选有限数字解析，兼容旧宿主省略该字段。
- **路由透出**：`src/stats-route.ts` 在 `fields=full`（经 `summaryRest`）、`fields=session` 及 `fields=chip` 中统一透出正值 `cacheSavedCost`。
- **前端克制展示**：`src/client/StatCard.tsx` 新增 `CacheSavedPill`（复用 `PeakCostPill` 的胶囊尺寸、窄列隐藏图标策略与 body-portaled hover/focus/click 浮层），在 `OverviewBoard` 与 `UsageView` 的缓存命中率卡片标题行展示 `省 {amount}` 并通过浮层展开对比明细；`CostPill` 在详情面板的用量行末尾以紧凑徽标展示 `已省 {amount}`。不增加常驻说明小字。
- **导出与工具**：`src/csv-export.ts` 在每日 / 模型 / 供应商 CSV 末尾追加 `缓存节省(CNY/USD)` / `Cache Saved (CNY/USD)` 列（`costReady === false` 时留空）；`src/agent-tool.ts` 在 `totals` 与 `day` / `model` / `provider` 分组行末尾追加可选 `cacheSavedCost`（按展示货币换算，定价不可用或为 0 时省略）。

## Alternatives considered

- **在前端按 `byModel` 总量和当前表价估算** —— 无法还原每条 `rateRow` 当时生效的峰谷时段、上下文档位、时间规则及渠道倍率，且排除计费渠道容易误计。输了：服务端 `attachCosts` 已经持有准确的 `rateRow` 与规则上下文，零额外 IO。
- **直接让 `bill-share.ts` 与 `annual-report.ts` 本次强行改造复用 `attachCosts`** —— 这两处还承载排除渠道参考价（`refCacheSaved`）与独立时间窗口径，且与并行开发分支存在文件冲突风险。输了：本次保持 `bill-share.ts` 零改动，仅对齐计算公式。
- **在缓存命中率卡片下方新增一行常驻节省文案** —— 会拉高 KPI 卡片行高，违反紧凑克制规范。输了：复用 `PeakCostPill` 同款标题行紧凑胶囊 + Hover 浮层。

## Consequences

- 换来：总览看板、单会话详情、Composer 胶囊、CSV 导出与 Agent 工具共享同一份准确且随货币/排除/倍率自动同步的 `cacheSavedCost`，无需重复扫盘重算。
- 代价：主统计与 `byDay` / `byModel` / `byProvider` 响应增加了一个可选数值字段，CSV 导出（每日/模型/供应商）末尾增加一列。
