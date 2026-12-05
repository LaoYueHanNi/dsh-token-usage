# DR: 上下文构成二级细拆（系统提示 / 工具定义 / 对话 / 注入 / 摘要）

Status: implemented

## Problem

[DR: 单会话运行时上下文健康监控与三维正交体检模型](../implemented/2026-11-28-session-context-health-model.md) 落地的 `ContextCompositionSnapshot.buckets` 只有 4 个桶，其中两个是黑盒混合桶：

1. `systemAndToolsDefTokens` 把系统提示词与工具定义 Schema 直接相加——即使宿主 `sessionProjections` 的 `contextBreakdown` 已经分别给出 `systemTokens` 与 `toolsTokens`；`request/header.tools` 也没有按内置 / MCP Server / 插件分组，更没有最重工具统计。
2. `conversationAndInjectedTokens` 把真实人工对话、宿主自动注入上下文（`AGENTS.md`、技能目录、技能正文按需加载、运行时快照、提醒通知、`developer/message`）与压缩摘要检查点节点混在一起。

结果是开发者无法回答两个高频问题：为什么新开一轮就已经占掉几 K 起步开销，以及某次输入突然跳涨 / 前缀缓存中断究竟源于工具注册表变化、系统提示变化、技能注入还是压缩。同时 `isImplicitSurface` 未包含宿主一等 `SurfaceEventType` 中的 `developer/message`，未显式携带 `surfaceOp` 的事件会被漏计。

细拆还必须满足三条硬约束：账面严格闭合（每层子项之和等于上一层桶，UI 才不会出现"合计不等于总数"）、口径诚实（一级总量优先对齐官方投影，二级子项明确标注为按结构比例归一化的估算）、零隐私泄漏（绝不向持久化或前端传递系统提示词、工具 Schema、`AGENTS.md` 或技能正文）。

## Decision

1. **Wire 协议扩展（[src/wire.ts](../../../src/wire.ts)）**：`buckets` 既有 4 个必填字段完全向后兼容保留，新增可选 `systemPromptTokens`、`toolsDefTokens` 与顶层可选 `breakdown?: ContextCompositionBreakdown`，并导出 `ToolDefGroupKind` / `ToolDefGroupItem` / `HeavyToolDefItem` / `SystemPromptBreakdown` / `ToolsDefBreakdown` / `InjectedContextCategory` / `InjectedContextCategoryItem` / `DynamicContextBreakdown` / `ContextStaticShiftReason` / `ContextStaticShift` / `ContextCompositionBreakdown`。持久化类型 `ContextHealthRollupSummary` 一字不改，`breakdown` 只存在于内存态快照（随 `fields=session` 按需返回，由 LRU 缓存）。
2. **纯函数细拆引擎（[src/context-composition.ts](../../../src/context-composition.ts)，零 I/O、零 Cordis 依赖）**：
   - `allocateProportionalTokens(total, weights)`：最大余数法整数守恒分配器。每项非负整数、各项之和严格等于 `total`、权重为 0 的项永远得 0；同小数部分按原数组下标破平局，浮点误差由确定性再平衡兜底。
   - 工具定义：解析 `request/header.tools`（容错非数组与非法条目），单工具权重取 `estimateHeuristicTokens(item)`（至少 1），名称单行清洗并截断 ≤ 80 字符；按宿主 MCP 命名规范 `mcp__<serverName>__`（服务名截断 ≤ 64 字符）、内置核心工具精确名集合与前缀、其余插件三分组；先按单工具权重一次归一化到 `buckets.toolsDefTokens`，再聚合分组（`tokens` 降序、同分按 `id`）与最重 Top 5（`tokens` 降序、同分按 `name`），保证组和严格等于一级桶。Header 无工具而一级桶非零时，`totalCount: 0` 且分组为空，不凭空捏造份额。
   - 系统提示词：`source.sections` 结构化路径优先（统计 `active` section；对名称含 `skill` 且 `contentIndex` 合法的 active section 估算其内容），无 `sections` 的旧 whole-prompt 消息回退到 `<available_skills>…</available_skills>` 块；最终按比例折算到 `systemPromptTokens`，为 0 时省略字段。
   - 动态节点：`user/message` 按 `source.kind` / `source.form` 优先级分类——`compact-checkpoint` 归压缩摘要，空或 `user` 归真实对话，`agent-instructions` / `skill-catalog`（或 `form: 'catalog'`）/ `skill-invocation` / `snapshot`（或 `runtime-context`、`time-context`、`tmux-context`）/ 其余非空 kind 分别归入六类注入；`developer/message` 一律归注入 `developer`；`assistant/message` 文本块仍归对话，`thinking` / `tool-call` 块保持推理与工具桶；`tool/*` 与 `system/message` 不进入动态窗口。
   - `buildContextComposition`：官方投影（静态底座超界时缩放到 `activeTokens`）、启发式五桶回退、无事件 / `activeTokens = 0` 回退三条路径全部满足 5 条守恒不变量（一级兼容桶 = 系统 + 工具；四桶之和 = `activeTokens`；`fixed.system.tokens` 与 `fixed.tools.tokens` 等于对应一级桶且分组之和一致；动态三部分之和 = `conversationAndInjectedTokens` 且注入分类之和 = `injectedTokens`）。
   - 最近一次显著底座变动 `lastStaticShift`（阈值 500 tokens）：`tools-changed` / `system-changed` / `skill-injected` / `compaction`，冷启动首帧只建基线不报；被后续压缩替换掉的技能注入不再上报；按 `seq` 保留最新一条。
3. **服务接入（[src/context-health-service.ts](../../../src/context-health-service.ts)）**：`isImplicitSurface` 补入 `'developer/message'`；`extractSessionContextFacts` 在存活节点上采集细拆 facts（只保留整数计数与脱敏工具名，不保留任何 Schema 或正文）、系统细拆与 `lastStaticShift`；`computeSnapshotFromEvents` 改用 `buildContextComposition` 产出向后兼容的 `buckets` 与 `breakdown`，并把 `activeTokens` 归一为非负整数以保证守恒；`estimateHeuristicTokens` 迁入引擎模块并由服务再导出，既有导入路径不变。
4. **隐私红线**：细拆输出只有分类枚举、计数、脱敏单行工具名 / MCP 服务名与估算 Token；工具 `description` / `parameters`、`AGENTS.md` 与技能正文只参与估算，从不进入 facts、快照、持久化或 wire。单测以哨兵字符串对整个 `SessionContextHealthSnapshot`、`sessions.json` 与 `rollup.json` 做序列化断言。

## Alternatives considered

- **继续在 `context-health-service.ts` 里就地扩展**：输在体积与可测性——该文件已近两千行且带 Cordis / 定价 / rollup 依赖，分配器、分组与 5 条守恒不变量需要纯函数单测，就地扩展只能靠端到端测试间接覆盖。
- **按浮点比例直接输出小数 Token**：输在账面闭合——二级子项相加会与一级桶差出 1~2 token，UI 出现"合计不等于总数"，也无法用断言锁定。
- **各子项各自四舍五入、不引入统一分配器**：输在同一问题且更隐蔽——每层各自舍入会让误差在两层之间累积，最终仍需补丁式修正。
- **把 `breakdown` 写进 `ContextHealthRollupSummary` 持久化**：输在隐私与体积——细拆携带工具名与 MCP 服务名，且会话级细拆只需按 `fields=session` 现算；持久化结构保持不变可让既有 `sessions.json` / `rollup.json` 零迁移。
- **把工具 Schema 原文或注入正文一并传给前端自行估算**：输在隐私红线——前端展示分类占比不需要原文，估算口径统一在服务端才能保证两层闭合。
- **等待宿主新增注入来源枚举字段**：输在依赖——宿主当前只暴露 `MessageSource` / `SurfaceEventType` 契约，细拆必须基于既有事件推导，缺失来源时以 `notice-and-other` 兜底而不是不报。

## Consequences

- 代价：新增一个纯函数模块与一组 Wire 类型，事件流扫描增加细拆采集与底座变动追踪开销（均为整数运算，无额外 I/O）；二级子项是按结构比例归一化的估算，口径必须在 UI 上标注为估算而非官方测量；旧快照与旧前端读不到 `breakdown` 时继续按 4 桶兼容渲染。
- 换来：系统提示 / 工具定义 / 对话 / 注入 / 摘要在一级与二级之间账面严格闭合，5 条不变量有单测覆盖全部测量路径；工具 Schema 按内置 / MCP Server / 插件分组并给出最重 Top 5，可解释"新会话起步开销"与"输入突然跳涨"；`developer/message` 不再漏计；持久化结构与隐私边界保持不变，后续两级构成明细 UI 可直接消费该契约。
