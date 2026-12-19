# DR: 供应商自定义倍率折扣（独立 `providerCostMultipliers` 字段，全链路实时折算）

Status: implemented

## Problem

在 DSH 实际使用中，用户常通过代理站、活动折扣（如 3 折 / 5 折 / 8 折充值）、包月折算或内部加价网关调用模型。此前 [按供应商费用排除](./2026-12-09-exclude-provider-cost.md) 只提供「全计（`1×`）」与「不计入（`0×`）」二值开关，无法表达按比例折算真实花费的场景；同时，若为了支持倍率而废弃或改写 `excludedCostProviders`，会破坏存量配置兼容、订阅额度卡片上的「计入费用」开关交互及已有预算排费语义。

## Decision

1. **采用独立配置字段，保留 `excludedCostProviders` 语义 100% 不变**：
   - 在 [src/wire.ts](../../../src/wire.ts) 与 [src/index.ts](../../../src/index.ts) 中新增独立的 `.volatile()` 配置字段 `providerCostMultipliers?: Record<string, number>`，不修改、不废弃 `excludedCostProviders`。
   - 合法键为去首尾空格的非空供应商路由键；合法值为有限数字且位于 `[0.001, 100]`（导出 `PROVIDER_COST_MULTIPLIER_MIN` / `PROVIDER_COST_MULTIPLIER_MAX` 与预设 `[0.3, 0.5, 0.8, 1]`）；归一化时自动省略等于 `1` 的冗余条目。
   - **明确优先级**：[resolveProviderCostMultiplier](../../../src/wire.ts) 判定 `excludedCostProviders`（`0×` 排费）严格优先于 `providerCostMultipliers`；当供应商被标记不计入费用时，其倍率在设置弹窗中置灰禁用且折算系数为 `0`。
2. **全链路实时折算，零账本改写、零桶误差**：
   - 原始 JSONL 账本绝不落盘改写，全部倍率均在读时实时折算、随时可逆。
   - 经由 `src/index.ts` 将 `effectiveProviderCostMultipliers` 透传至全部计费路径：[src/stats.ts](../../../src/stats.ts)（含 `scaleBucketCosts` 保证四桶费用之和与折后总费用严格一致，排费参考价 `excludedCost` 仍保留目录原价）、[src/stats-query.ts](../../../src/stats-query.ts)、[src/stats-route.ts](../../../src/stats-route.ts)、[src/session-request-details.ts](../../../src/session-request-details.ts)、[src/budget-guard.ts](../../../src/budget-guard.ts)、[src/budget-summary.ts](../../../src/budget-summary.ts)、[src/bill-share.ts](../../../src/bill-share.ts)、[src/bill-share-route.ts](../../../src/bill-share-route.ts)（`includeExcluded=1` 仅放开排费、仍保留自定义倍率）、[src/annual-report.ts](../../../src/annual-report.ts)、[src/annual-report-route.ts](../../../src/annual-report-route.ts)、[src/export-route.ts](../../../src/export-route.ts) 与 [src/agent-tool.ts](../../../src/agent-tool.ts)。
   - `loader/volatile-update` 捕获 `providerCostMultipliers` 变更后自动失效汇总缓存、重刷 `BudgetGuard`，前端同步触发 `providerCostMultipliersChanged()` 并清空单会话 LRU 缓存实现零重启热生效。
3. **平滑复用供应商管理弹窗与克制展示**：
   - 在 [src/client/ExcludedProvidersDialog.tsx](../../../src/client/ExcludedProvidersDialog.tsx) 内为每家供应商增加快捷预设（`0.3×` / `0.5×` / `0.8×` / `1×`）与自定义数值输入，保留既有 `onSave` 接口完全向后兼容；未设置任何自定义倍率时配置卡摘要与原有文案完全一致。
   - 在 [src/client/UsageRows.tsx](../../../src/client/UsageRows.tsx) 的供应商行仅对非 `1×` 且未排费的供应商展示紧凑语义微标（如 `×0.5`），悬停提示展示倍率与折算前的目录原价。

## Alternatives considered

- **用 `providerCostMultipliers` 的 `0` 值合并替代 `excludedCostProviders`** —— 否决。会引入存量 `cordis.yml` 双向迁移风险，破坏订阅额度页签、预算弹窗与单测对 `excludedCostProviders` 的二值语义（例如排费后仍需保留“目录参考原价 `excludedCost`”且“不计入费用”与“打折后依然参与预算熔断”是两种不同状态）。
- **把倍率写死到每条已落盘的 JSONL 请求记录里** —— 否决。用户随时可能调整代理站折扣率或事后补填历史渠道折扣；实时折算无数据迁移负担且随时可逆回 `1×`。
- **仅在前端展示层把金额乘以倍率，后端预算与导出不变** —— 否决。会导致看板金额与预算硬熔断、账单分享图、年度报告、CSV 导出和 Agent 工具口径分裂；全链路在服务端统一折算才能保证单一真相源。

## Consequences

- 代价：14 个服务端计费模块需透传 `providerCostMultipliers` 并在 `stats.ts` 保持四桶折算零偏差；当同一供应商在不同历史时期曾更换折扣率时，当前单值倍率按最新值实时重算整段区间（不维护按日期分段的倍率历史表）。
- 换来：零配置迁移成本、不改写原始账本、排费与倍率语义清晰解耦；用户可在设置卡一键按折扣/倍率折算真实支出，看板、趋势图、预算熔断、账单分享、年报、CSV 与 Agent 工具口径 100% 一致，由 [tests/provider-multipliers.spec.ts](../../../tests/provider-multipliers.spec.ts) 全链路守卫。
