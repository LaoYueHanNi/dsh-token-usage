# DR: 单会话预算上限（Session Cap）与会话级临时放行

Status: rejected — 现有全局与按供应商日/月预算已覆盖主要控费需求，单会话上限仅在按量贵价 API 无人值守长循环下有增量价值，当前不值得引入有状态增量账本、持久化覆盖文件与 CostPill 写操作复杂度

## Problem

在已落地[消费预算与超支硬熔断](../implemented/2026-12-06-budget-limit-and-hard-block.md)和[按供应商粒度的独立消费预算](../implemented/2026-12-16-provider-scoped-budget.md)后，插件已具备自然日 / 自然月维度的全局与分供应商控费能力。但当单个会话陷入工具调用死循环，或派发大量子智能体（subagent）失控循环时，在触达全局或供应商日上限之前，单个失控会话可能耗尽全天预算，并连带触发全局硬熔断阻断其他正常会话。

参考开源竞品 `PerryLink/dsh-budget` 的 `session → daily → monthly` 三级拦截模型，需要评估是否在 `dsh-token-usage` 中引入单会话预算上限（Session Cap）与对应的会话级解封机制。

## Proposal

1. **按会话血缘树（`rootSessionId`）合并计费与阻断**：
   - 沿用[侧边对话归属主会话与下钻分析展示](../implemented/2026-12-24-side-conversation-attribution-and-drilldown.md)的血缘口径，将根会话、任意嵌套深度子智能体（`origin === 'subagent'`）与侧边对话（`origin === 'side'`）归并至同一 `rootSessionId` 按全生命周期累计计费（跨自然日/跨月不清零）；普通分支（fork）保持独立额度。
   - 在 `BudgetGuard` 中以 `ctx.sessions.get(id)`（运行时 `header`）→ 实时 `session/event` 内存血缘表 → `sessions.json` 持久化索引三级同步解析 `rootSessionId`，消除新建子代理首跳请求的写盘竞态。
2. **零热路径 I/O 的「基线快照 + 实时增量」账本**：
   - 复用 `BudgetGuard` 单飞后台刷新的 `whole.bySession`（RMB 基准）构建全量会话树基线，并与日/月快照解耦（跨午夜不随日预算一起 fail-open）；
   - 请求入账时通过内存共享计费函数（含峰谷规则、`excludedCostProviders` 与 `providerCostMultipliers`）同步累加单条增量，封堵工具循环与子代理并发窗口；
   - `llm/stream` 同步钩子按 `session → provider → global` 顺序拦截，且单会话放行永不击穿全局或供应商硬熔断。
3. **两级控制与 `CostPill` 内联解封**：
   - 在 `BudgetConfig` 下扩展 `session?: { cny?, usd?, warnRatio?, hardBlock? }`，于 `ProviderBudgetDialog` 顶部全局卡片内增加紧凑单行配置（解释文案收敛进 `?` + `HoverHint`）；
   - 新增持久化文件 `<dataDir>/session-budget-overrides.json`（接入 `src/migrate.ts` 迁移白名单）与写接口 `PUT /token-usage/session-budget`，支持在 `CostPill` 弹层内对当前会话树执行「调高上限」或「本会话放行」。

## Alternatives considered

- **极简防失控版（无持久化覆盖与调额输入框，仅内存态「本次放行」）** —— 虽可省去 `session-budget-overrides.json` 与 `migrate.ts` 迁移成本，但仍必须将 `BudgetGuard` 升级为有状态的「基线 + 实时增量 + 三层血缘追踪」引擎，并把原本纯只读的 `CostPill` 变为带写操作路由的交互组件；在缺少真实高频痛点支撑前，核心复杂度并未本质消除。
- **通过斜杠命令（如 `/budget unblock session`）替代 `CostPill` 弹层解封** —— 仅依赖命令记忆与手动输入会话操作，与本插件纯 GUI 卡片 + 输入栏胶囊的交互范式割裂，且同样无法省去底层账本与血缘归属维护成本。
- **维持现状，依托全局/供应商日、月预算与 `CostPill` 实时可见性（当前采纳）** —— 保持 `BudgetGuard` 作为纯派生只读快照缓存和 `CostPill` 作为只读展示胶囊的简洁边界，避免为低频边缘场景长期背负状态一致性与 UI 拥挤债务。

## Risks

- **核心收益群体过窄**：对于包月套餐（`excludedCostProviders`）、低价模型（如 DeepSeek 官方 API）及人工值守的日常交互对话，单会话金额上限几乎不触发或可人工随时停止；真正不可替代的场景仅限「按量贵价 API + 无人值守 `/goal` 或重度子代理蜂群」。
- **长期架构与 UI 膨胀代价**：引入单会话上限会把 `BudgetGuard` 从纯只读快照缓存变为跨日解耦、基线/增量双层对账的有状态引擎，任何定价、倍率、峰谷、血缘或目录迁移改动都需额外守卫一致性，同时进一步推高已接近饱和的 `CostPill` 信息密度。
- **重新引入条件**：当实际使用或社区反馈出现多起「无人值守长任务 / 子代理蜂群烧穿日预算并连带阻断其他正常会话」的真实案例时，优先从极简版（单会话上限 + 纯内存单次放行）重新评估切入。
