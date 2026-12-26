# DR: 按供应商路由键排除账单费用计算

Status: implemented

## Problem

在 `dsh-token-usage` 中，费用是在汇总读取时用 token 乘目录价现算出来的，不落盘在逐条 JSONL 账本记录上；供应商字段记录的是路由键 `source.provider`（详见 [按供应商统计维度](../implemented/2026-10-28-provider-usage-dimension.md)），不参与去重，也不是模型计价身份。

用户同时使用包月订阅套餐（如 Zhipu / Kimi / MiniMax Coding Plan、OpenCode Go、Command Code 等）与按量付费 API 时，订阅路由产生的大量 token 会被统一按 API 目录价折算进总费用、预算进度与预算硬熔断中，导致「实际应付 API 账单」与日/月消费预算严重失真。需要一种克制的排除机制：把指定路由键对应的请求从费用汇总中归零，同时完整保留 token、请求数、失败数与缓存命中率，且不改动账本格式、不引入模型归属猜测或配额采样折算。

## Decision

> [!NOTE]
> 本决策中的 `byHour` 落盘粒度已于 2026-12-14 由 [DR: 小时趋势沿用逐请求费率身份](./2026-12-14-hourly-rate-aggregation.md) 取代。

1. **配置契约与热更新（[src/index.ts](../../../src/index.ts)、[src/wire.ts](../../../src/wire.ts)）**
   - 插件 `Config` 与 Schemastery Schema 提供 `.volatile()` 字段 `excludedCostProviders?: string[]`，默认缺省（等价于 `[]`），存储「不计入费用」的供应商路由键列表。空配置下所有既有数字保持不变。
   - `validateConfig` 校验该字段为数组且每项为非空字符串（严格拒绝空串 `""`，确保缺失路由键的「缺失供应商」无法被标为不计入）。[src/wire.ts](../../../src/wire.ts) 收口 `normalizeExcludedCostProviders`、`excludedCostProviderSet`、`isProviderCostExcluded`、`excludedCostProvidersEqual` 与 `excludedCostProvidersExactEqual` 五个零 I/O 纯函数供宿主与客户端共用。
   - 配置更新沿用 `loader/volatile-update` 热更新链路，无需重启宿主；清空配置时，若继承层存在非空数组则显式写入 `[]` 覆盖继承层，否则直接 `unset('excludedCostProviders')` 保持用户配置层洁净。
   - 宿主缓存上一次规范化后的 `excludedCostProviders` 快照，在 `loader/volatile-update` 中仅当 `excludedCostProvidersEqual` 判定集合真实变化时才对 `BudgetGuard` 先执行 `clear()` 再触发 `refreshBudgetGuardIfNeeded()`，保证将订阅供应商设为不计入后 0ms 解封并异步重算新水位，同时避免修改无关配置误清预算缓存。
2. **统一排除口径与供应商聚合粒度（[src/rollup.ts](../../../src/rollup.ts)、[src/stats.ts](../../../src/stats.ts)）**
   - `isProviderCostExcluded(provider, excludedSet)` 是全仓唯一判定入口：空或缺失路由键恒返回 `false`，仅非空路由键命中集合时返回 `true`。
   - `UsageHourRow`（单日 24h 趋势图）与 `UsageAuxRow`（全部旁路运行开销，含无会话归属调用）携带可选 `provider?: string` 键。格式 5 首次加入这两个维度的供应商键，格式 6 从保留供应商键的小时费率单元折叠 `byHour`。旧缓存首次读取按需从本地 JSONL 重建 `rollup.json`。前端 `hourSeries` 继续按 `hour` 合并 `(hour, model, provider)` 行。
   - `attachCosts` 对命中集合的 `rateRows` 仍按完整目录价（含峰谷与节假日规则）求值并计入 `excludedCost`（统计窗口内 `excludedProviderCount`），但不计入 `totalCost`、`bucketCosts`、`byDay`、`byHour`、`byModel`、`byProvider`（归零并附带 `costExcluded: true` 与可选参考价 `excludedCost`）、`bySession` 与 `aux` 费用；同时完全跳过 `peakCost` / `offPeakCost` / `peakRequests` / `peakTokens` / `offPeakSaving` 全部五项累加，当前窗口有效计费峰时请求归零时自然省略 `peakBreakdown`。
   - `byModel` 汇总 `excludedCost` 与 `allCostExcluded`；`unpricedModels` 仅收集「存在非排除请求的未定价模型」，前端模型行 `<UnpricedModelTag />` 与 `CostPill` 统一以 `unpricedModels` 为准。
3. **全消费端共用同一归零规则（[src/stats-query.ts](../../../src/stats-query.ts)、[src/stats-route.ts](../../../src/stats-route.ts)、[src/budget-guard.ts](../../../src/budget-guard.ts)、[src/session-request-details.ts](../../../src/session-request-details.ts)、[src/export-route.ts](../../../src/export-route.ts)、[src/csv-export.ts](../../../src/csv-export.ts)、[src/agent-tool.ts](../../../src/agent-tool.ts)）**
   - 仪表盘、设置页、会话页（含 `stats-route.ts` 中的主查询 `loadCostedStats`、子代理汇总 `summarizeChildren`、全局预算 `monthSummary`，以及 `requestSeriesSplitOf` 和 `buildSessionRequestDetails`）、`CostPill`、`BudgetGuard`（不仅在预算水位计算中剔除排费供应商，也在 `checkBlock` 同步热路径直接放行处于 `excludedCostProviders` 中的路由，确保全局或单供应商硬熔断触发后切换至不计费供应商仍可正常对话）、全部 6 种 CSV 导出以及 `token_usage_stats` 工具全部消费同一排除集合。
   - **`requestSeriesSplitOf` 与峰谷提示**：不计入请求同步归零 `cost`、`costBuckets`、`peakCost` 并清除 `isPeak`（保证零费用柱不标峰时且主/辅拆分守恒）；会话级活跃峰谷提醒 `peakSchedule` 跳过不计入供应商与 `allCostExcluded` 模型。
   - **实时请求池 `RequestDetailView`**：新增 `pricingStatus: 'excluded'` 与可选参考价 `excludedCost`；[src/client/RequestPool.tsx](../../../src/client/RequestPool.tsx) 在主面板与历史表行直显灰色删除线参考价（未定价显示灰色 `—`）+ 弱化「不计入」徽章，隐藏 `PeakCostTag` 且不报未定价备注。
   - **CSV 导出**：`provider` 与 `records` CSV 新增「计费状态 / Billing Status」列（`计入 / 不计入`、`Included / Not included`）；`records` 导出中不计入记录在定价就绪时费用输出 `0.0000`，`isPeak` 保留客观时段事实。
   - **轻量查询与 Wire 零增噪**：`/token-usage/stats` 支持 `fields=providers` 轻量查询（仅返回全账本 `byProvider` 与 `providerNames`，跳过会话/项目/活动洞察/上下文体检等重计算）供插件设置页使用；`chip`、`session`、`full` 与 `whole` 响应仅在窗口内存在不计入请求时携带 `excludedCost` / `excludedProviderCount`；`token_usage_stats` 仅按需附带 `totals.excludedCost`、`excludedProviders` 与 provider 分组 `costExcluded`。
   - **独立于上下文体检与活动习惯**：[单会话上下文健康模型](../implemented/2026-11-28-session-context-health-model.md)、全局上下文体检的额外损耗金额以及 [src/activity-insights.ts](../../../src/activity-insights.ts) 中的 `peakSplit` / `peakScheduleHours` 均不受供应商费用排除影响。
4. **三个配置入口，统一灰色参考价语言，清晰正反语义（[src/client/index.ts](../../../src/client/index.ts)、[src/client/ExcludedCostText.tsx](../../../src/client/ExcludedCostText.tsx)、[src/client/ExcludedProvidersDialog.tsx](../../../src/client/ExcludedProvidersDialog.tsx)、[src/client/UsageRows.tsx](../../../src/client/UsageRows.tsx)、[src/client/DashboardCards.tsx](../../../src/client/DashboardCards.tsx)、[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx)、[src/client/UsagePanelPage.tsx](../../../src/client/UsagePanelPage.tsx)、[src/client/UsageView.tsx](../../../src/client/UsageView.tsx)、[src/client/CostPill.tsx](../../../src/client/CostPill.tsx)、[src/client/RequestPool.tsx](../../../src/client/RequestPool.tsx)、[src/client/StatCard.tsx](../../../src/client/StatCard.tsx)、[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)、[src/client/card-form.ts](../../../src/client/card-form.ts)、[src/client/pricing-associations.ts](../../../src/client/pricing-associations.ts)、[src/client/locales.ts](../../../src/client/locales.ts)）**
   - 开关采用正向文案 **「计入费用 / Include in cost」**，关闭态标识与副行统一使用弱化灰色 **「不计入 / Not included」**；所有开关均标明供应商显示名，缺失供应商行（`''`）不渲染开关。
   - **灰色参考价直显**：全局供应商列表、模型行（`allCostExcluded`）、实时请求池与 `CostPill` 模型拆分共用 `ExcludedCostValue`，直接展示灰色弱化删除线目录价（或灰色 `—`）+「不计入」徽章。
   - **入口一：全局「供应商」列表**：[src/client/index.ts](../../../src/client/index.ts) 将 `configForms` target 透传至 `TokenUsageSection` 与 `UsagePanelPage`（不可写或旧宿主无 `configForms` 时优雅降级为只读展示）；每条具名供应商行放置开关，经 `toggleExcludedCostProvider` 串行排队基于最新快照写入，标题栏右侧提供「全部设置」跳转插件设置卡。
   - **入口二：插件设置页（摘要行 + 二级弹窗）**：`TokenUsageCard` 仅保留一行当前状态摘要（「全部供应商均计入费用」或「已设 N 家供应商不计入费用」）与「管理供应商」按钮，不在设置表单内直接平铺供应商列表，也不在挂载时提前发请求；点击后打开原生 `<dialog>` 二级弹窗 `ExcludedProvidersDialog`，按需请求 `?fields=providers`（失败时降级仅展示已配置路由键），列出账本具名供应商与已配置无历史记录旧路由键的并集（达 6 家及以上自动提供名称/路由键搜索过滤），旧路由键标「无历史记录」，弹窗内独立「取消 / 保存」经共享串行队列 `saveExcludedCostProviders` 一步提交并关闭弹窗。
   - **入口三 · 全局「订阅额度」卡片**：合并卡将主路由与所有别名作为一组，通过 `toggleExcludedCostProviders` 一次写入整个排除字段。混合设置、读回验证和失败反馈见[全局订阅额度总览](./2026-12-11-global-quota-overview-tab.md)。
   - **单会话页与 KPI 费用卡纯静态克制**：不在单会话页放全局开关，也不在 KPI 费用卡挂载 hover 浮层；仅存在不计入请求时，费用卡与 `CostPill` 面板显示弱化灰色副行「不计入 ¥x」（目录价为 0 时显示「不计入 N 家供应商」），全不计入时主值弱化显示 `¥0.00` 旁附灰色删除线原价，默认全计费时零增噪。
   - **写入与缓存失效**：三个入口共享同一配置目标的串行队列。每次有效变更基于队首最新快照执行一次字段写入，验证用户层及生效值后调用一次 `excludedCostProvidersChanged()`，清理 `usage-view-cache` 与 `CostPill` 缓存并广播刷新所有挂载视图。

## Alternatives considered

- **按模型归属或套餐采样估算「每 1% 额度值多少钱」并展示等值成本列** —— 输在复杂度与脆弱性。同一模型可经多个路由访问，套餐额度窗口与计费权重不透明且经常变动；本插件坚持纯旁路可对账原则，不在汇总层猜模型归属或造采样估值，也不新增等值成本列。
- **将排除状态写入 JSONL 账本或保留开关时刻的时间戳边界** —— 输在可逆性与一致性。账本只记录客观用量事实；用户补标或误切开关时应能即时覆盖全部历史并可逆恢复，不引入难以解释的「某天之前算、之后不算」断层。
- **开关主标签命名为「订阅按 API 计费」** —— 输在日常认知冲突。对于本来就是按量付费的普通 API 供应商，旁边显示「订阅按 API 计费：开」会让用户困惑「我这不是订阅为何开着」；改为正向「计入费用」与对称关闭态「不计入」，并将订阅场景放在说明文案里，两类供应商语义均通顺。
- **在插件设置卡主表单里直接平铺全部历史供应商列表** —— 输在表单冗长与阅读干扰。插件设置卡本身已承载目录、镜像源、预算、全量同步等多项配置，若直接展开全部历史供应商开关，会严重拉长表单并增加无效首屏请求；收口为一行状态摘要加「管理供应商」二级 `<dialog>` 弹窗（支持独立滚动、搜索过滤与弹窗内一步保存/取消），主表单保持紧凑且弹窗体验完整。
- **在单会话用量页平铺供应商计费开关或在 KPI 费用卡挂载 Hover 快捷浮层** —— 单会话页的局部范围容易与开关的全局作用域混淆，KPI 卡上的浮层会在鼠标掠过时遮挡数据。全局供应商列表、全局订阅额度卡和插件设置页提供三个配置入口，单会话页与 KPI 费用卡沿用灰色「不计入」提示。
- **对不计入请求的费用列完全隐藏金额、只显示纯文字标签** —— 输在信息密度与直观性。使用包月订阅的用户仍希望直接看到该请求/供应商按目录价折算值多少钱；直接以灰色删除线金额配合弱化「不计入」徽章呈现，既明确不计入总账单，又直观保留参考价值。
- **不升级 rollup 格式，保留 `byHour` / `auxRows` 不含 `provider` 字段** —— 输在对账穿帮。单日 24h 费用趋势柱图依赖 `byHour`，运行开销卡依赖 `auxRows`；若缺 `provider`，同一模型混走订阅与按量路由时会出现顶部费用卡归零但下方 24h 费用柱和运行开销仍计费的明显矛盾。
- **实时请求池复用 `pricingStatus: 'priced'`（显示正常 `¥0.00`）或 `'unpriced'`** —— 输在语义混淆。复用 `'priced'` 会把不计入的高消耗请求显示成免费 `¥0.00` 并残留峰时徽章，复用 `'unpriced'` 会误触「未定价模型」备注；显式增加 `'excluded'` 状态才能清晰区分「未定价」「零消耗」与「不计入」。
- **同步将上下文体检的「额外损耗」或活动洞察的「峰谷请求习惯」随订阅供应商归零** —— 输在诊断价值与历史快照一致性。订阅套餐并不意味着旧工具残留、缓存失效或高峰期使用习惯不存在，且全局体检损耗标量已落盘在 `sessions.json`，强行联动会破坏体检基准与历史数据一致性。

## Consequences

- **代价**：
  - 旧聚合格式在升级后首次查询时从本地 JSONL 账本只读重建 `rollup.json`，耗时随历史体量增加。按 `provider` 细化会增加小时计价单元和 `auxRows` 的行数。
  - 多上游聚合网关（如 Magpie）或同一路由键混跑套餐与按量请求的路由（如 OpenRouter）仍按路由键粗粒度一并生效，本版不做模型名猜归属或采样细拆。
- **所得**：
  - 在不改动任何账本文件的前提下，所有看板、趋势图、子代理、请求池、输入框胶囊、全局预算硬熔断、CSV 导出与 Agent 工具共享同一套可逆、即时生效的不计入费用口径；默认配置下零增噪、数据 100% 兼容。
  - 包月订阅用户既能让实付账单与预算熔断回归真实按量支出，又能在列表和请求池中直接看到灰色参考目录价，且上下文体检与活动习惯诊断保持完整基准不受干扰。
