# DR: 按供应商路由键排除账单费用计算

Status: proposed

## Problem

在 `dsh-token-usage` 中，费用是在汇总读取时用 token 乘目录价现算出来的，不落盘在逐条 JSONL 账本记录上；供应商字段记录的是路由键 `source.provider`（详见 [按供应商统计维度](../implemented/2026-10-28-provider-usage-dimension.md)），不参与去重，也不是模型计价身份。

用户同时使用包月订阅套餐（如 Zhipu / Kimi / MiniMax Coding Plan、OpenCode Go、Command Code 等）与按量付费 API 时，订阅路由产生的大量 token 会被统一按 API 目录价折算进总费用、预算进度与预算硬熔断中，导致「实际应付 API 账单」与日/月消费预算严重失真。需要一种克制的排除机制：把指定路由键对应的请求从费用汇总中归零，同时完整保留 token、请求数、失败数与缓存命中率，且不改动账本格式、不引入模型归属猜测或配额采样折算。

## Proposal

1. **配置契约与热更新（[src/index.ts](../../../src/index.ts)、[src/wire.ts](../../../src/wire.ts)）**
   - 在插件 `Config` 新增 `.volatile()` 字段 `excludedCostProviders?: string[]`，默认空数组 `[]`，存的是「不计入费用」的供应商路由键列表。空配置下所有既有数字保持完全不变。
   - `validateConfig` 校验每项为非空字符串（严格拒绝空串 `""`，确保没有路由键的「缺失供应商」无法被标为排除），读取时规范化去重排序。配置更新沿用现有 `loader/volatile-update` 热更新链路，与 [消费预算上限](../implemented/2026-12-06-budget-limit-and-hard-block.md) 一致，无需重启宿主；清空配置时支持以显式 `[]` 覆盖继承层。
2. **统一排除口径与 rollup 粒度补齐（[src/rollup.ts](../../../src/rollup.ts)、[src/stats.ts](../../../src/stats.ts)）**
   - 抽取唯一判定纯函数 `isProviderCostExcluded(provider, excludedSet)`：空或缺失路由键恒返回 `false`，仅非空路由键命中配置集合时返回 `true`。
   - 为 `UsageHourRow`（单日 24h 趋势图）与 `UsageAuxRow`（带会话归属的运行开销）补充可选 `provider?: string` 键，将 `ROLLUP_AGGREGATE_FORMAT` 从 `4` 升至 `5`，升级后首次读取自动重建 `rollup.json`，**不改动任何 JSONL 账本文件**。
   - `attachCosts` 对命中排除集合的 `rateRows` 仍按完整目录价（含峰谷与节假日规则）求值，将金额计入 `excludedCost`（并统计窗口内 `excludedProviderCount`），但不计入 `totalCost`、`bucketCosts`、`peakBreakdown`、`byDay`、`byHour`、`byModel`、`byProvider`（归零并可选保留目录参考价）、`bySession` 与 `aux` 费用；若当前窗口有效计费的峰时费用归零则省略 `peakBreakdown`；仅出现在已排除供应商下的未定价模型不再进入 `unpricedModels` 告警。
3. **全消费端共用同一归零规则（[src/stats-query.ts](../../../src/stats-query.ts)、[src/stats-route.ts](../../../src/stats-route.ts)、[src/budget-guard.ts](../../../src/budget-guard.ts)、[src/session-request-details.ts](../../../src/session-request-details.ts)、[src/export-route.ts](../../../src/export-route.ts)、[src/csv-export.ts](../../../src/csv-export.ts)、[src/agent-tool.ts](../../../src/agent-tool.ts)）**
   - 仪表盘、设置页、会话页（含趋势图 `requestSeriesSplitOf` 与实时请求池 `buildSessionRequestDetails`）、输入框胶囊 `CostPill`、全局预算快照与 `BudgetGuard` 硬熔断、CSV 导出（含逐条 `records` 导出，并在 `provider` CSV 新增「计费状态 / Billing Status」列）以及只读 Agent 工具 `token_usage_stats`（补充 `excludedCost` 与 `excludedProviders` 上下文）全部消费同一排除集合。
   - `loader/volatile-update` 检测到 `excludedCostProviders` 变更时，对 `BudgetGuard` 先执行 `clear()` 再触发 `refreshBudgetGuardIfNeeded()`，保证已触发硬熔断的会话在排除订阅供应商后 0ms 解封并异步重算新水位。
   - **明确独立于上下文体检**：[单会话上下文健康模型](../implemented/2026-11-28-session-context-health-model.md) 与全局上下文体检中的额外损耗金额继续按 API 目录价核算（订阅不消除上下文腐烂与缓存失效浪费），不随账单排除归零。
4. **三个入口，一份配置，清晰正反语义（[src/client/UsageRows.tsx](../../../src/client/UsageRows.tsx)、[src/client/DashboardCards.tsx](../../../src/client/DashboardCards.tsx)、[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx)、[src/client/UsageView.tsx](../../../src/client/UsageView.tsx)、[src/client/StatCard.tsx](../../../src/client/StatCard.tsx)、[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)、[src/client/card-form.ts](../../../src/client/card-form.ts)、[src/client/usage-view-cache.ts](../../../src/client/usage-view-cache.ts)）**
   - 开关标签采用正向文案 **「计入费用 / Include in cost」**（默认开 = 正常按 API 计费，关 = 排除费用），必须明确带供应商显示名（经 `providerNames` 解析，缺省回退路由键）；副文案/提示明确说明「只影响费用，用量仍在，对全部历史生效（适用于包月订阅）」。多供应商会话为每家各放一个开关，不提供看不出对象的总开关；缺失供应商行（`''`）不渲染开关。
   - **全局用量「供应商」列表**（侧栏大屏与 `Settings → Token Usage` 共用）：每条具名供应商行放置该开关，被排除行费用列显示弱化「已排除」（hover 显示目录价）；板块标题栏右侧放一次「全部设置」按钮，经 `pluginNavigation.openBundle` 跳转插件设置卡。
   - **会话用量页**：为当前作用域（跟随「会话 / 含子代理」切换）实际出现过的每个具名供应商各放一个同样的开关。
   - **插件设置页**：列出「账本里出现过的供应商」与「已配置排除但近期无流量的路由键」的并集，不铺开整个模型目录；无历史记录的旧路由键标记弱化「无历史记录」，切回「计入费用」并保存后自动从配置清除。
   - **费用卡副行与缓存失效**：仅在当前窗口存在被排除供应商的请求时，在费用 KPI 卡下方显示一行「已排除 ¥x」（若被排除请求全为未定价模型导致目录价为 0，则显示「已排除 N 家供应商」），默认零增噪。任意入口切换开关提交成功后，同步广播客户端失效事件，清理 `usage-view-cache` 与 `CostPill` 快照缓存并刷新视图。

## Alternatives considered

- **按模型归属或套餐采样估算「每 1% 额度值多少钱」并展示等值成本列** —— 输在复杂度与脆弱性。同一模型可经多个路由访问，套餐额度窗口与计费权重不透明且经常变动；本插件坚持纯旁路可对账原则，不在汇总层猜模型归属或造采样估值，也不新增等值成本列。
- **将排除状态写入 JSONL 账本或保留开关时刻的时间戳边界** —— 输在可逆性与一致性。账本只记录客观用量事实；用户补标或误切开关时应能即时覆盖全部历史并可逆恢复，不引入难以解释的「某天之前算、之后不算」断层。
- **开关主标签命名为「订阅按 API 计费」** —— 输在日常认知冲突。对于本来就是按量付费的普通 API 供应商，旁边显示「订阅按 API 计费：开」会让用户困惑「我这不是订阅为何开着」；改为正向「计入费用」并将订阅场景放在说明文案里，两类供应商语义均通顺。
- **不升级 rollup 格式，保留 `byHour` / `auxRows` 不含 `provider` 字段** —— 输在对账穿帮。单日 24h 费用趋势柱图依赖 `byHour`，运行开销卡依赖 `auxRows`；若缺 `provider`，同一模型混走订阅与按量路由时会出现顶部费用卡归零但下方 24h 费用柱和运行开销仍计费的明显矛盾。
- **同步将上下文体检的「额外损耗」随订阅供应商归零** —— 输在诊断价值与历史快照一致性。订阅套餐并不意味着旧工具残留与缓存失效没有效率浪费，且全局体检损耗标量已落盘在 `sessions.json`，强行联动会破坏体检基准与历史数据一致性。

## Acceptance criteria

- 默认配置下（`excludedCostProviders` 缺省或为 `[]`），全量看板、会话页、输入框胶囊、预算、CSV 导出与 Agent 工具的所有数字与现行版本 100% 一致，费用卡不出现「已排除」副行。
- 任一入口关闭某具名供应商的「计入费用」开关后无需重启：该供应商全部历史与新增请求的费用在大屏、设置页、单日 24h 趋势图、运行开销卡、会话页（含趋势图与实时请求池）、输入框胶囊、全局预算与硬熔断、全部 6 种 CSV 导出以及 `token_usage_stats` 工具中同步归零，token、请求数、失败数与缓存命中率保持不变；费用卡显示「已排除 ¥x」（金额与重新打开后恢复的费用差值一致，含峰谷/节假日计价）。
- 再次打开该开关后，历史费用、峰谷拆分与预算水位完整恢复；若此前已触发预算硬熔断，排除订阅供应商后在 0ms 内解除拦截并异步重算新预算快照。
- 缺失供应商（`''`）无法被写入配置，界面不渲染其开关，费用始终保留计算。
- 三处入口读写同一份 volatile 配置，在全局供应商列表或会话页切开关后，`CostPill` 与空闲态会话页缓存立即失效刷新。
- 上下文体检的额外损耗金额不受供应商费用排除影响。
- `pnpm run typecheck`、`pnpm run check:decisions`、`pnpm run build:all` 与全部新增/既有 Vitest 单测通过。

## Risks

- **网关与混合路由天然按路由键粗粒度生效（本版不做细拆）**：Magpie 等多上游聚合网关在账本中通常共享单一路由键，关闭后会将其背后所有上游费用一并归零；OpenRouter 等同一路由键下同时存在套餐与按量请求的场景也无法按供应商切分。本版不通过模型名或采样补丁兜底，在文档与提示文案中明确边界。
- **Rollup 升级一次性重建**：`ROLLUP_AGGREGATE_FORMAT` 升至 `5` 后，已有用户升级首次查询会从本地 JSONL 账本自动重建一次 `rollup.json`（只读重建、不改账本，历史体量极大时首屏耗时略有增加）。
- **多入口并发写入 volatile 配置**：全局页与会话页采用点击即提交，插件设置页沿用表单暂存保存；需要确保快速连续点击多个供应商开关时串行化写入或基于最新快照合并，避免后写覆盖先写。
