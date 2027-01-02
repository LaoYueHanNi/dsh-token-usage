# DR: SessionTimingStore 全链路打通至会话榜、账单分享、CSV 与 Agent 工具

Status: implemented

## Problem

在 [会话用量页新增跨两列实际用时卡片与 4×2 头部布局](../implemented/2027-01-01-session-execution-duration-and-4x2-kpi-band.md) 落地后，`SessionTimingStore` 仅服务于单会话 `fields=session` / `fields=full` 视图，其余四处下游消费面仍停留在旧口径或缺失执行耗时维度：

1. **全局会话榜缺失执行用时与轮次**：`SessionUsageRow` 未携带 `ExecutionTimingSummary`，用户在全局「会话」榜单中只能看到 Token、命中率与费用，无法直接分辨长短会话或观察并发子代理去重后的真实墙钟耗时。
2. **范围账单分享并发子代理耗时虚高**：`src/bill-share.ts` 直接累加范围内所有 `UsageRecord.latencyMs`。当一个任务并发拉起多个子代理同时运行时，简单累加会把 10 分钟的并行工作虚高放大成 30–40 分钟；且若直接读取全会话 `wallMs` 而不按 `[from, to]` 窗口裁剪，跨日会话会把窗口外的历史耗时混入当日账单。
3. **CSV 导出缺少会话执行耗时与明细首字延迟**：`exportSessionCsv` 缺少墙钟用时、模型用时、工具用时、轮次与平均首字延迟列；`exportRecordsCsv` 缺少 `firstTokenLatencyMs` 列，难以在表格软件中进行完整的性能与耗时复盘。
4. **只读 Agent 工具 `token_usage_stats` 与 UI 口径不一致**：模型调用 `token_usage_stats` 查询 `current_session` 或 `groupBy: 'session'` / `'model'` 时无法获取真实去重墙钟用时、轮次与平均首字延迟（TTFT），无法与单会话 UI 卡片对齐。

## Decision

以现有纯内存有界 LRU `SessionTimingStore` 为单一宿主真源，经两项最小增量能力扩展后打通全部四条链路：

1. **`SessionTimingStore` 窗口裁剪与零盘读控制（`src/session-timing.ts`、`src/stats.ts`）**：
   - `aggregateSessionTimings` 与 `SessionTimingStore.summarize` 新增可选 `window?: { startMs?: number; endMs?: number }`，在求区间并集前对每段 `[start, end]` 执行窗口交集裁剪，保证跨日会话在范围账单分享中仅计入 `[from, to]` 窗口内的真实墙钟占用。
   - `SessionTimingStore.summarize` 新增可选 `hydrate?: boolean`（默认 `true`）；设为 `false` 时仅读取存活会话与已命中 LRU 的缓存条目、绝不触发冷会话读盘。
   - `src/stats.ts` 导出 `collectSessionSubtreeIds(summary, meta)`，与 `buildSessionRows` 严格共享同一祖先归属算法，确保每个根会话的成员集合（含子代理与侧边对话）在会话榜、CSV 导出与 Agent 工具间完全一致。
2. **全局会话榜后端透出与前端紧凑展现（`src/wire.ts`、`src/stats-route.ts`、`src/client/UsageRows.tsx`）**：
   - `SessionUsageRow` 末尾追加可选 `executionTiming?: ExecutionTimingSummary`。
   - `/token-usage/stats` 全量视图（`scoped === undefined`）按 6 路并发为前 64 条会话启用懒加载（远低于 256 槽位 LRU 上限，避免首次加载抖动与缓存逐出），对第 65 条及之后的会话以 `hydrate: false` 零 I/O 复用热缓存与活跃会话。
   - 前端 `UsageRows` 在会话次行 `rowSub` 末尾以紧凑单行追加 `实际用时 · X 轮`，并用复用的 `HoverHint` 收纳模型/工具/均首字/步数明细与并发去重说明，零额外行高、无常驻说明小字。
3. **范围账单分享去重墙钟（`src/bill-share.ts`、`src/bill-share-route.ts`、`src/index.ts`）**：
   - `ComputeBillShareInput` 新增可选 `executionTiming?: ExecutionTimingSummary`。当存在正 `wallMs` 时优先采用宿主权威去重墙钟。
   - `createBillShareRoute` 在无单模型/单渠道子会话切分过滤时，按 `[from, to]` 本地日窗口调用 `sessionTimingStore.summarize`；在带模型/渠道过滤或缺少会话日志回退路径下，`computeBillShare` 对记录的 `[startedAt, settledAt]`（缺 `startedAt` 时以 `[time - latencyMs, time]` 还原）求区间并集去重，同时在完全无记录耗时时保留对 `perfLatencyMsSum` 的向后兼容回退，彻底根治并发子代理耗时虚高。
4. **CSV 导出与只读 Agent 工具对齐（`src/csv-export.ts`、`src/export-route.ts`、`src/agent-tool.ts`、`src/index.ts`）**：
   - `exportSessionCsv` 在末尾追加 5 列：`Wall Time (ms)` / `LLM Time (ms)` / `Tool Time (ms)` / `Turns` / `Avg TTFT (ms)`（中文对应 `实际用时(ms)` / `模型用时(ms)` / `工具用时(ms)` / `轮次` / `平均首字(ms)`）；`exportRecordsCsv` 末尾追加 `First Token Latency (ms)` / `首字延迟(ms)`；`createExportRoute` 在 `kind=session` 时复用 `sessionTimingStore.summarize`（上限 256 条冷加载）填充各会话行。
   - `createTokenUsageStatsTool` 新增可选 `executionTiming` 注入：在 `totals` 末尾追加与 UI 同口径（优先 `perfStreamFirstMsSum / perfStreamCount`，回退 `ttftMs / steps`）的 `avgTtftMs`；在 `scope === 'current_session'` 时于顶层末尾透出 `executionTiming` 块；在 `groupBy === 'session'` 时为截断后的 Top `limit`（≤20）会话行挂载 `wallMs`、`llmMs`、`toolMs`、`turns`、`avgTtftMs`；在 `groupBy === 'model'` 时同步挂载 `avgTtftMs`。

## Alternatives considered

- **在全局会话榜中对全部 1000 条 `SESSION_ROW_LIMIT` 冷会话无限制触发磁盘 hydration** —— 淘汰。`SessionTimingStore` 的纯内存 LRU 上限为 256，全量冷扫不仅会显著拖慢全局总览首次加载，还会立即把排在前面的热会话逐出缓存导致循环回填。限制为前 64 条冷加载 + 其余 `hydrate: false` 零盘读复用热缓存，兼顾覆盖面与响应速度。
- **在全局会话榜对 `wallMs` 做日期窗口裁剪但保留全会话 `llmMs` / `toolMs`** —— 淘汰。`SessionTimingFoldState` 的 `llmMs`、`toolMs`、`turns` 为会话级累计值；若仅把 `wallMs` 裁剪为单日区间而保留全会话 `llmMs`，会导致跨日会话在悬浮明细中出现 `wallMs < llmMs` 的伪并发重叠，且与点进单会话页面后的数字割裂。因此窗口裁剪仅用于只展示单一 `totalLatencyMs` 的范围账单分享，会话榜保持与单会话详情 100% 同口径。
- **将各会话的执行用时持久化到 `sessions.json` 或 `rollup.json`** —— 淘汰。引入新的落盘字段会牵连全量扫描、旧数据迁移与子代理并发区间的跨会话持久化合并；复用 `SessionTimingStore` 内存 LRU + 按需惰性回填零磁盘 schema 负担。

## Consequences

- **所得**：单会话详情、全局会话榜、范围账单分享卡、CSV 导出与 `token_usage_stats` Agent 工具五处全面统一至同一 `SessionTimingStore` 真实去重墙钟与 TTFT 口径，彻底解决并发子代理耗时虚高问题，且全部新增协议字段与 CSV 列均靠末尾追加，保持完全向后兼容。
- **代价**：全量会话榜与 `kind=session` CSV 导出在冷启动首次访问时会对最多 64 / 256 个历史会话执行受并发限流（6 路）的只读日志回填；未命中冷加载上限且未打开过的历史旧会话行省略耗时胶囊，打开或命中缓存后即刻展现。
