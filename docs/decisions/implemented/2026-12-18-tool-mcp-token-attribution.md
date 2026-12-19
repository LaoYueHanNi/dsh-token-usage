# DR: 工具 / MCP 吃 Token 排行与脱敏开销归因

Status: implemented

## Problem

在既有的 [上下文健康监控（ADR-0001）](./2026-11-28-session-context-health-model.md)、[全局上下文体检看板（Step 2A）](./2026-11-28-global-context-health-summary.md) 与 [二级上下文占用构成拆解（R2-a）](./2026-12-05-context-composition-breakdown.md) 中，用户可以看到工具定义（`request/header.tools`）的静态体积分布与当前滞留超龄的 Top 工具结果条目，但缺少以「具体工具」和「MCP 服务 / 来源」为视角的全生命周期消费归因，导致长对话和高花费场景下无法快速回答：
1. 哪些具体工具或 MCP 服务累计吐出了最多 Token、甚至触发了 `>20K` 的高体量峰值；
2. 某类工具结果进入上下文后平均滞留多少轮，经缓存重读放大了多少总 Token 与费用；
3. 若将该模型归因汇总到跨会话全球看板，如何在持久化与线缆边界严格保证不泄露工具入参、本地文件路径和返回正文。

## Decision

在现有 `token-usage-context-health` 上下文体检链路下增量增加「工具 / MCP 吃 Token 排行」归因能力，保持「关闭体检即零额外扫描与开销」和「零隐私正文泄漏」原则：

1. **同源复用来源分类与 O(N) 跨步滞留重读前缀和统计（`src/tool-attribution.ts`、`src/context-health-service.ts`、`src/context-health.ts`）**：
   - 在 `extractSessionContextFacts` 中统一识别分叉继承边界（`session/end-seed { inherited: true }`）与导入历史事件，只对会话自身 `assistant/message` 与 `tool/result` 建立存活区间 `[startStep, endStep)`；
   - 遇到 `compaction/prune` 单节点替换时截断原体积区间并按剪枝后估算 Token 开启续存区间（同时保留原始剪枝前体量用于返回体量分桶）；遇到 `compaction/end` 或多节点替换则终止移除节点的后续重读统计；
   - 在 `computeSnapshotFromEvents` 中按每步实际命中的模型缓存读单价（未定价返回 `null`）构造前缀和数组，O(1) 得出每次调用和每个工具的重读 Token（`rereadTokens`）与重读费（`rereadCost`）；排序与截断主轴统一以重读量（`rereadTokens`）降序为主，避免未定价高重读工具在混排时被已定价低重读项挤出；
   - 按每步及调用的本地日期（`YYYY-MM-DD`，优先对齐用量记录时间戳 `record.time`）进行按日切片：单日会话仅持久化 10 字节 `day` 标签（零膨胀），仅跨天会话持久化 `byDay` 日切片；全局带 `from`/`to` 查询时仅汇总落在窗口内的日切片（跨天留存结果仅计入窗口内发生的重读步数，历史日已清除的工具不污染「今天」），窗口完整覆盖整会话时直接复用顶层无损峰值；
   - 静态 Schema Token（`schemaTokens` 与 `schemaTokensBySource`）直接对齐 `ToolsDefBreakdown` 的归一化分配结果，确保已调用来源的详情弹窗反映该 MCP 服务的完整静态定义体积（含同服务下未调用的工具定义），并在跨会话聚合时按最新观测值去重（绝不跨会话累加静态定义）。
2. **严格脱敏元数据契约与平滑向后兼容（`src/wire.ts`、`src/rollup.ts`、`src/session-meta.ts`、`src/stats.ts`、`src/client/stats-client.ts`）**：
   - 持久化与线缆传输仅保留单行有界脱敏元数据：`toolName`、`sourceKind`（`mcp` / `builtin` / `plugin`）、`sourceId`、`sourceName`、`serverName`、`calls`、`schemaTokens`、`totalOutTokens`、`avgOutTokens`、`peakOutTokens`、`retainedTurnsSum`、`avgRetainedTurns`、`rereadTokens`、`rereadCost`、`sizeBuckets`（`<2K` / `2–8K` / `8–20K` / `20K+`）、Top 3 轮次或关联会话引用，以及单日 `day` / 跨天 `byDay` 本地日期切片；
   - 编码期不提取 `arguments` / `readFilePath` / `targetSummary` / 正文内容；`coerceContextHealthRollupSummary` 与 `coercePersistedToolAttribution` 均执行白名单重构，物理丢弃任何异常键；`persistIfMissingOrStale` 在缺少 `toolAttribution` 的旧会话被打开时按需回填，旧快照缺字段时稳定忽略不报错。
3. **极简重读量排行 + 按需弹窗深度分析（`src/client/ToolAttributionPanel.tsx`、`src/client/GlobalContextHealthPanel.tsx`、`src/client/ContextHealthCard.tsx`、`src/client/locales.ts`）**：
   - **主卡片保持零噪声**：宽屏下在 `detailGrid` 下方只占左列对齐，仅展示总重读量（`rereadTokens`）、`按工具 / 按来源` 切换、多来源时的来源筛选，以及按重读 Token 降序排列的紧凑条形排行（序号、来源色点、工具/来源名、重读量与占比）；
   - **点击条目按需浮层深度分析**：点击任意工具或来源行，在条目旁以与插件 `HoverHint` / `AdvisoryDetailPopover` 同源的紧凑锚定浮层（`useFloatingOverlay` + `createPortal`）展示核心双指标（累计重读、单次最高重读及原始输出 × 滞留步数）、按需呈现的紧凑键值明细（有调用时展示输出汇总与滞留放大，纯历史留存重读时隐藏全 0 输出/空分布柱并说明来源）、单条分段输出分布，以及可直达的 Top 3 高重读会话（全局）或 Top 3 轮次调用（单会话）；
   - **单会话「用量」卡片**：在操作栏 `占空间的工具` 按钮之后新增默认折叠的 `工具消耗 (N)` 入口（不撑爆首屏且保持 `占用构成` 为首位），全局默认展示 Top 10、单会话默认 Top 8 并支持一键展开全部；所有文案由对称的 `zh`/`en` 字典驱动。

## Alternatives considered

- **新建独立的后台日志扫描通道或扩展用量 JSONL 记录字段** —— 淘汰。独立扫描会在上下文体检关闭时带来额外磁盘与 CPU 开销，也容易与 `context-composition` 工具来源划分和滞留轮数统计产生双口径偏差；纳入现有 `ContextHealthService` 单次事件流遍历可保持单源一致并在 `contextHealthEnabled === false` 时实现真正零开销。
- **在静态检查或前端按实时消息推算工具排行** —— 淘汰。无法覆盖已被主动剪枝（`compaction/prune`）或已被早期压缩移除的历史工具吐出，也会遗漏历史会话在全局「上下文体检」中的归因汇总。
- **在全局排行榜按工具跨会话直接累加 `schemaTokens`** —— 淘汰。工具静态定义每会话仅注册一次，跨 N 个会话直接求和会使 Schema 占比被放大 N 倍；改为按最新会话估算与来源分组累加，更真实反映每次请求的上下文固定税。

## Consequences

- **所得**：用户可在全局「上下文体检」与单会话「用量」页签下快速定位高消耗 MCP 服务与工具及其跨轮重读放大倍率，且所有统计结果与既有上下文占用、滞留损耗数字同源一致。
- **代价**：每个已扫描会话在 `sessions.json` 与 `rollup.json` 的 `contextHealth` 对象下新增了最多 30 条轻量化纯标量工具统计项；旧快照在下次打开或执行设置页「开始扫描」后按需补全。
