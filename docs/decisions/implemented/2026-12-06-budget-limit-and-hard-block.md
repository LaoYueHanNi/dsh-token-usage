# DR: 消费预算上限、全局费用评估与可选硬熔断保护

Status: implemented

## Problem

用户在日常使用或开启自动委派子代理时，往往只有等到月底或账单异常才发现当日或当月模型消费已经超出预期；现有 `token-usage` 插件虽然能事后汇总并展示费用，但缺少「按自然日/自然月设定上限、达到阈值即预警、可选在超支后阻止继续发起新对话请求」的预算守护能力。

设计该能力必须解决五个核心边界问题：

1. **展示与筛选解耦**：页面上的单会话视角、时间筛选、项目/模型过滤不能改变「全局今日/本月消费是否已触及预算」的客观事实。
2. **多币种独立语义**：用户可能配置人民币（`CNY`）或美元（`USD`）的国内/海外定价源，直接按默认汇率把人民币上限硬折算成美元会引发「用户填的整数上限在另一币种下莫名漂移」或错杀。
3. **热路径同步拦截与绕过重试**：`agent-loop` 只有在 `llm.stream()` 返回迭代器**之前**（`started === false`）收到抛出，才会立即中止本轮并直接结束，不会落盘空尝试 `assistant/attempt` 也不触发 `agent/request-error` 与 `llm-retry` 的自动退避重试；同时，上下文压缩与会话标题/Auto 审查/翻译等后台旁路调用绝不能被预算熔断卡死。
4. **定价不可用与零点跨日 fail-open**：缺少云端定价表、历史记录不全或刚跨过本地自然日/自然月零点时，宁可放行并触发异步刷新，也绝不能用过期或缺失的数据误拦正常对话。
5. **配置变更即时生效与统计污染隔离**：用户在设置卡片调高上限或关闭「超支后暂停新对话」后必须 0ms 生效；本地熔断触发的 `turn/end` 错误不应混入供应商真实失败率统计。

## Decision

1. **Wire 协议与双币种独立配置（[src/wire.ts](../../../src/wire.ts)）**：
   - 新增常量 `BUDGET_WARN_RATIO_DEFAULT`（`0.8`）、`BUDGET_WARN_RATIO_MIN`（`0.5`）、`BUDGET_WARN_RATIO_MAX`（`0.99`）与 `BUDGET_EXCEEDED_CODE`（`'BUDGET_EXCEEDED'`），并将 `DEFAULT_USD_EXCHANGE_RATE = 7` 单源收口到零 I/O 的 `wire.ts`（由 [src/pricing.ts](../../../src/pricing.ts) 再导出）。
   - `BudgetConfig` 按 `{ daily?: { cny?, usd? }, monthly?: { cny?, usd? }, warnRatio?, hardBlock? }` 独立存储两币种上限（`0` 显式表示关闭该周期上限）。
   - `BudgetSnapshot`（含 `currency`、`warnRatio`、`hardBlock`、`costReady`、`periods`、`overall`、`blocked`）作为可选字段 `budget?: BudgetSnapshot` 挂载在 `StatsPayload`（`whole` 与 `session` 两分支）及 `UsageSummary` 上；当前活跃币种未配置任何正数上限时完全省略该字段，保持零预算用户零负载。
2. **纯函数预算评估与 0ms 重算引擎（[src/budget.ts](../../../src/budget.ts)）**：
   - `validateBudgetConfig` 严格拒绝非对象、未知键、负数/非有限金额、越界 `warnRatio`（`[0.5, 0.99]`）与非布尔 `hardBlock`。
   - `localDayAndMonthKeys` 采用与 `src/stats.ts` 完全一致的本地自然日 `YYYY-MM-DD` 与自然月 `YYYY-MM` 口径。
   - `evaluateBudgetSnapshot` 仅对当前币种正数上限的周期按 `daily` 在前、`monthly` 在后评估；费用在 `currency === 'USD'` 时按 `usdExchangeRate > 0 ? usdExchangeRate : DEFAULT_USD_EXCHANGE_RATE` 换算；`costState !== 'ready'` 时返回 `costReady: false`、各周期 `spent/ratio/level: null`、`overall: null`、`blocked: false`（fail-open）。
   - `reapplyBudgetConfig` 用最新配置同步重算同币种、周期键仍有效的 `spent`。定价未就绪、周期键过期、或新配置启用了快照中缺少的周期时返回 `undefined`。同月内的跨日判断由守卫使用内部缓存日期完成。
   - `formatBudgetExceededMessage` 生成包含超支周期（今日/本月）、已用/上限金额、百分比以及设置页恢复指引的报错文本。
3. **统计路由全局口径挂载（[src/stats-route.ts](../../../src/stats-route.ts)）**：
   - `StatsRouteOptions` 通过 `budgetConfig?: () => BudgetConfig | undefined` 读取实时配置。统计路由、Agent 工具和 `BudgetGuard` 共用 [全局预算计算](../../../src/budget-summary.ts)。有正数预算上限时，从已加载的全局汇总取本月首日至今日的用量，使用同一个定价上下文、汇率和供应商排除集合计算日/月费用，无额外文件读取。统计路由将快照挂载到 `whole` 和 `session`（含 `full` / `chip` / `session`）响应上，Agent 工具沿用同一口径。守卫和统计查询共用 [逐记录费率解析](../../../src/stats-query.ts)。
4. **插件热配置、`BudgetGuard` 与 `llm/stream` 同步硬熔断（[src/budget-guard.ts](../../../src/budget-guard.ts)、[src/index.ts](../../../src/index.ts)、[src/usage-record.ts](../../../src/usage-record.ts)）**：
   - `Config` 与 Schemastery Schema 将整个 `budget` 对象标为 `.volatile()`，`validateConfig` 放行并委托 `validateBudgetConfig` 校验。
   - `BudgetGuard` 维护全局 `BudgetSnapshot` 内存缓存与单飞合并刷新循环（`scheduleRefresh()` 串行/合并防重入，目录迁移 `clear()` 带 generation 隔离，异常仅 `logger.warn`）；同步判定入口 `checkBlock` 在关闭硬熔断、无预算、无缓存、跨日/跨月或 `costReady === false` 时均 fail-open（并按需异步触发刷新），命中缓存时通过 `reapplyBudgetConfig` 使调高上限或关闭开关 0ms 生效。
   - 日预算、月预算和两者同时启用时，共用守卫内部的计算基准日。基准日在刷新开始时取本地日期，计算即使到午夜后才完成，也沿用开始时的日期。同月跨日后的首个请求放行并触发刷新，月预算仍汇总本月首日至当日的账单，超额时恢复拦截。
   - [模型价格关联](2026-10-10-model-pricing-associations.md) 实际提交时清除快照、丢弃旧代在途计算，并按需刷新。幂等请求、过期 revision 或目录 token，以及落盘失败，保留旧快照。镜像同步成功后仅使用当前目录的定价上下文核对预算所用的指纹及美元预算的汇率。已缓存计价依据变化时清除快照，只有在途计算已过期时则丢弃其结果并保留有效缓存。相同镜像或仅改变展示信息时沿用原判定并后台刷新。账本与定价读取均在异步刷新中完成，`llm/stream` 同步栈只读内存。
   - 在 `start()`、账本写入 settle 后（仅当开启硬熔断且配置预算时）、`loader/volatile-update`、定价同步成功、全量同步完成与目录迁移完成后触发刷新；在 `ctx.inject(['llm'], ...)` 的 `llm/stream` waterfall 监听器中放行 `purpose === 'compaction'` 与 `classifyAuxRequest(options) !== undefined`，仅对主对话与子代理请求在返回 `AsyncIterable` 前同步抛出 `LlmError`（优先 `LlmError.fromFailure({ code: BUDGET_EXCEEDED_CODE, message })`，兼容 `0.2.1-rc.3` 构造器及无 `LlmError` 测试环境回退）。`@deepseek-ai/dsh-llm` 按 [DR: 官方 @deepseek-ai/* 运行时依赖改声明为 peerDependencies](../implemented/2026-08-27-official-deps-as-peer.md) 纳入 `peerDependencies`。
   - `recordFromTurnEnd` 在遇到 `event.data.reason.error.code === BUDGET_EXCEEDED_CODE` 时返回 `null`，避免本地预算熔断污染供应商失败率。
5. **前端三处挂载、双币种独立配置表单与 `0` 覆盖语义（[src/client/BudgetBar.tsx](../../../src/client/BudgetBar.tsx)、[src/client/CostPill.tsx](../../../src/client/CostPill.tsx)、[src/client/card-form.ts](../../../src/client/card-form.ts)、[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)）**：
   - **未配置零噪声门控**：当当前展示币种无预算配置时，大屏、设置页与 `CostPill` 均零渲染变化；仅当配置了有效上限时，在 `OverviewBoard` 指标行下方（及空筛选提示上方）挂载单行紧凑 `BudgetBar`（采用后置货币符号与千分位格式 `formatBudgetPair`），并在 `CostPill` 触发器（仅 `warn` / `exceeded` 显示 5.5px 语义微点）和最大宽度 300px 的内容自适应展开面板贴底全局预算栏（每日/每月各占一行、右对齐金额与百分比，无内部进度条与套娃外框）中呈现全局预算。
   - **双币种草稿与 `0` 覆盖继承层**：`CardForm` 按当前选中的 `pricingRegion`（`domestic` → `CNY` / `overseas` → `USD`）联动展示对应币种限额，并在内部独立跟踪两套草稿以避免切换定价区时丢失或覆盖另一币种。清空一个原本由继承层提供正值的限额时，保存会显式写入 `0` 以压过设置系统的递归合并，无继承正值时则省略字段并在全空时 `unset('budget')`；保存回读使用深度字段比对 `budgetEquals` 判定写入是否落地。

## Alternatives considered

- **只在 `llm/stream` 回调内部异步读取磁盘账本再抛错**：输在时序契约——同步 waterfall 若先返回 `AsyncIterable` 再在生成器体内 `await` 抛错，`agent-loop` 的 `started` 已置为 `true`，会触发 `assistant/attempt` 落盘、错误重试链路与更晚的异常路径，且每次对话发送都要承担额外文件读延迟。
- **把预算配置做成单币种数值并在切换地区时自动按汇率折算**：输在可预期性——用户设定的 `¥50` 若随云端汇率微调变成 `$7.14`，或手动改完汇率后旧上限突然超支，极易造成认知混乱与误拦截；独立保存 `cny` / `usd` 上限可让不同区配置互不干扰。
- **在统计路由直接读取页面筛选后的 `summary.byDay` 计算预算**：输在口径失真——用户在详情页切到某天或过滤某项目/会话时，芯片或面板上的全局今日/本月预算状态会随筛选条件跳变甚至归零。
- **镜像每次同步成功都清除预算快照**。重复同步会在后台计算期间临时放行原本已经超额的请求。按预算实际使用的计价依据比较，可以保留仍有效的判定，同时覆盖只变汇率的美元预算。
- **连同 `compaction` 与旁路辅助调用一并硬熔断**：输在可用性与死锁风险——对话接近上限时恰好需要上下文压缩整理会话，或需要生成标题与安全审查；放行压缩与后台辅助调用只拦截新发起的主对话与子代理生成，既止损又不破坏会话收敛。
- **记录 `BUDGET_EXCEEDED` 到失败账本**：输在指标真实性——本地预算保护并非上游模型供应商故障，写入 `failures` 与 `failuresByCode` 会拉低「模型请求成功率」，误导排障。

## Consequences

- 代价：主进程新增内存级 `BudgetSnapshot` 缓存与后台异步刷新循环；在 `hardBlock` 开启且配置了上限时，每次写入账本或触发配置变更会多一次当月范围的汇总重算（依托 rollup 与记录缓存）；`package.json` 的 `peerDependencies` 新增 `@deepseek-ai/dsh-llm`（与官方包治理策略一致）。
- 真实计价依据变化后，到新快照算出前主对话暂时放行。宿主内写入和同步会触发失效，进程外直接修改价表依靠后续预算刷新发现。
- 换来：无论前端处于全量统计页、单会话详情页还是顶部状态栏，都能以同一份全局口径拿到精确的日/月预算进度；主对话与子代理支持 0ms 热生效、无重试、不污染供应商失败率的硬熔断保护，同时对压缩、辅助调用、定价缺失与零点跨日保持 fail-open 安全退化。
