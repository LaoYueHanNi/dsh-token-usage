# DR: `token_usage_stats` Agent 工具补齐自然周期、按需环比与缓存超时观测

Status: implemented

## Problem

在 [DR: `token_usage_stats` Agent 工具扩展配额余量、工具重读与多维过滤](../implemented/2026-12-21-agent-tool-quota-reread-and-filters.md) 落地后，插件在 `v0.5.9 ~ v0.5.10` 陆续上线了[侧边对话归属与下钻](../implemented/2026-12-24-side-conversation-attribution-and-drilldown.md)、[智谱 GLM 重置卡展示与自动兑付](../implemented/2026-12-22-glm-reset-card-auto-redeem.md)、[发消息前缓存丢失预警与全局观测](../implemented/2026-12-24-pre-send-cache-survival-prediction.md)、自然周/自然月快捷筛选，以及[大屏 KPI 周期环比与日均](../implemented/2026-12-19-kpi-period-over-period-delta.md)。此时 `token_usage_stats` 只读自查工具存在四处明显滞后：

1. **快捷区间缺口**：仅支持 `today / 7d / 30d / all / custom`，Agent 被问及“昨天 / 本周 / 上周 / 本月 / 上月花了多少”时必须自行换算起止日并走 `custom`，既容易算错周一为始的自然周边界，也无法自动触发自然周期完整周/月对齐。
2. **`summary` 缺少周期环比与日均**：`loadCostedStats` 已经支持按 `compare` 模式在服务端一次聚合上期汇总，但 Agent 工具仍硬编码 `includeComparison: false`，导致模型无法直接给出请求数、费用、总 Token、缓存命中率的环比 Δ% / pp 及双期日均。
3. **缺少缓存超时风险自查维度**：用户无法让 Agent 自查各 `供应商 + 模型族` 的历史缓存超时预警阈值、命中/超时丢失次数及当前会话停顿时长是否已逼近失效区。
4. **细粒度只读信息未对齐**：会话统计未透出侧边对话折叠计数与费用，智谱配额项也未透出脱敏后的重置卡库存摘要。

同时，工具必须继续坚守 [DR: UTF-8 BOM CSV 导出路由与默认关闭的 Agent 只读自查工具](../implemented/2026-12-06-csv-export-and-readonly-agent-tool.md) 确立的轻量、只读与隐私脱敏边界：不塞入多周热力图二维矩阵、不暴露设置写操作或更新检查，也不得向模型上下文泄露内部卡片 ID、上游原始报错或任何凭据。

## Decision

1. **抽离前后端共享的自然周期纯函数（[src/date-range.ts](../../../src/date-range.ts)、[src/client/day.ts](../../../src/client/day.ts)）**：
   - 将零 Node 依赖、browser-safe 的 `dayKeyOf`、`shiftedDayKey`、`yesterdayRange`、`weekToDateRange`（周一为始）、`lastWeekRange`、`monthToDateRange`、`lastMonthRange` 抽离到独立模块 `src/date-range.ts`，由 `src/client/day.ts` 重新导出以保持前端 API 100% 兼容，并由 `src/agent-tool.ts` 直接复用，杜绝前后端自然周/月边界漂移。
   - `token_usage_stats` 的 `range` 枚举扩展为 `today | yesterday | this_week | last_week | 7d | 30d | this_month | last_month | all | custom`，解析出具体边界后若出现 `from > to` 抛出 `ToolArgsError`。
2. **`summary` 分组按需返回周期环比与双期日均（[src/agent-tool.ts](../../../src/agent-tool.ts)）**：
   - 仅在 `groupBy === 'summary'` 且 `scope === 'global'` 时向共享 `loadCostedStats` 传入 `includeComparison: true`；其余分组（`day` / `project` / `model` / `session` / `provider` / `tool_reread` / `cache_survival` / `quota`）及 `current_session` 作用域保持 `includeComparison: false`，避免拖慢其他查询。
   - 未手动覆写 `from`/`to` 时，自然周期对齐策略与大屏保持一致：`this_week` → `prev-week`、`this_month` / `last_month` → `prev-month`，其余有界区间（1..366 天）走等长 `contiguous`。
   - 响应按需附带紧凑的 `comparison` 块（`mode`、`spanDays`、`previousFrom`、`previousTo`、`previousSpanDays`、`previous`、`delta`、`dailyAvg.current` / `dailyAvg.previous`）；缓存命中率与 `totals.cacheHitRate` 保持同一分母（`input + cacheRead + cacheWrite`）以确保单响应内数值严格自洽；上期基数为 0 时省略对应 Δ% / pp，定价不可用或全排费时省略费用环比与日均费用。
   - `includeHeatmap` 维持 `false`，绝不向模型上下文灌入多周热力图二维矩阵。
3. **新增 `groupBy: 'cache_survival'` 只读分组（[src/agent-tool.ts](../../../src/agent-tool.ts)）**：
   - 仅当显式请求 `groupBy === 'cache_survival'` 时复用 `readRecentCacheSamples`（共享内存滑窗指纹缓存）与 `summarizeCacheSurvivalOverview`，按 `provider + modelFamily` 返回拟合状态（`fitted | collecting`）、预警阈值 `missFromMs`、命中/超时丢失/被吸收抖动次数、实测停顿间隔摘要（`maxHitIdleMs` / `minExpiredMissIdleMs` / `maxExpiredMissIdleMs` / `lastSampleAt`），支持 `provider` / `model`（兼容快照名、模型族与 canonical 别名）过滤与 `limit`（1..20）截断。
   - 在 `scope === 'current_session'` 下额外复用 `extractSessionCacheAnchor`、`fitCacheSurvival` 与 `evaluatePreSendCacheStatus` 附带轻量的 `currentSession` 即时停顿评估（无额外磁盘读取）。
4. **顺带透出侧边对话计数与脱敏后的智谱重置卡只读库存（[src/agent-tool.ts](../../../src/agent-tool.ts)）**：
   - 侧边对话：`groupBy: 'session'` 行在 `sideCount > 0` 时透出 `sideConversationCount` 与可选 `sideConversationCost`（按当前币种换算，与 `subagentCount` 对称）；`scope: 'current_session'` 在当前窗口折叠了侧边对话时于顶层透出 `sideConversations` 计数。
   - 智谱重置卡：`quota` 分组下当 `QuotaOverviewItem.resetCards` 存在可用库存或自动兑付状态时，投影为紧凑只读摘要（`fiveHourCount`、`weekCount`、`earliestExpireAt` / `earliestExpireTime` 与脱敏后的 `autoRedeem` 状态），严格剥离 `recordId`、`grantType`、卡片明文数组与上游原始 `autoRedeem.error.message`。
   - 所有新增输出字段维持 `additionalProperties: false` 严格 JSON Schema 闭环，并同步更新设置卡中英文提示文案（[src/client/locales.ts](../../../src/client/locales.ts)）。

## Alternatives considered

- **在 `agent-tool.ts` 中直接 `import` `src/client/day.ts` 或复制一套自然周/月计算代码** —— 输在架构分层与维护一致性：直接反向导入 `src/client/*` 会破坏服务端不依赖客户端代码的单向边界，而复制实现则埋下未来边界漂移风险；抽离零依赖的 `src/date-range.ts` 同时被服务端工具与 `src/client/day.ts` 复用最干净。
- **在所有 `groupBy` 分组中默认附带 `comparison` 块，或同时吐出 53 周热力图矩阵** —— 输在延迟与上下文体积：绝大多数按模型/按项目/按配额的查询不需要上期对比，默认开启会多跑一遍 `rateRows` 聚合且增加每轮返回的 JSON Token；热力图二维矩阵包含 371 个日格，直接返回会严重浪费上下文，且模型完全可以按需通过 `groupBy: 'day'` 查区间日序列。
- **在 `quota` 中透传完整 `QuotaResetCardsSummary`（含 `fiveHour`/`week` 卡片数组与 `autoRedeem.error`）或新增重置卡兑付写工具** —— 输在最小暴露与只读原则：卡片数组含内部 `recordId` 与 `grantType`，`autoRedeem.error.message` 可能包含上游原始文本，且重置卡兑付属于不可逆上游写操作，必须留在人工确认后的专用配额面板，绝不暴露给只读自查工具。
- **让 `comparison.delta.cacheHitRatePp` 采用客户端 `hitRateDisplay` 的 `input + cacheRead` 分母，而保留 `totals.cacheHitRate` 的 `input + cacheRead + cacheWrite` 分母** —— 输在单次响应自洽性：同一份 JSON 输出里出现两套不同口径的缓存命中率会误导模型二次推导；保持与 `totals.cacheHitRate`（及 `bill-share` / `annual-report`）一致的三项分母可确保 `totals.cacheHitRate`、`comparison.previous.cacheHitRate` 与 `comparison.delta.cacheHitRatePp` 严丝合缝。

## Consequences

- **所得**：Agent 可通过单一并发安全只读工具直接按自然周期查账、获取同源周期环比与双期日均、观测各路由与当前会话的缓存超时风险、识别侧边对话开销并查看脱敏后的智谱重置卡库存，全程零热力图噪音、零写操作与零敏感信息泄露。
- **代价**：新增轻量共享模块 `src/date-range.ts`；`token_usage_stats` 的参数枚举与输出 Schema 略有扩展（仍受 `agentToolEnabled` 默认关闭门控，未开启时零 Schema Token 开销）。
