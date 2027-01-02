# DR: 会话用量页新增跨两列实际用时卡片与 4×2 头部布局

Status: implemented

## Problem

会话「用量」页顶部 KPI 行原为 6 张单行卡片（请求数、费用、总 token、命中率、平均首 token、token 速度）加右侧 `TokenMixCard`，缺少会话级真实执行耗时视角：DSH 原生输入框底部胶囊虽已提供「轮次/步数」「模型用时」「工具调用用时」「首 token」「输出速度」，但缺少按轮次区间合并后的**实际用时（Elapsed time）**、等待首字与模型输出分段拆分，以及「含子会话」整树去重耗时。

同时，若直接由前端拼装原生 `sessionStats` 投影与宿主墙钟，会面临四个口径与工程问题：
1. **工具耗时含人类交互等待**：DSH 工具批次调度在 `pipeline.prepare()`（权限审批）前先落盘 `tool/call`，`ask_user_question` 亦为标准工具，因此审批与提问等待同时计入 `toolMs` 与真实墙钟；按模型顺序提交 `tool/result` 也会放大并行工具累加值。
2. **Fork 继承前缀割裂**：DSH 原生 `sessionStats` 投影全量 fold 整条日志（包含 fork 继承的父会话事件），而本插件的请求数、费用、总 token 严格按 `isOwnSessionEvent` 仅统计本分支。
3. **下钻与双源错拍**：用户在子代理表格下钻到子会话时（`scope === 'session' && focusId !== sessionId`），前端 `useProjection('sessionStats')` 仍绑定外层主会话；且前端 WS 投影与宿主 250ms 防抖 HTTP 响应错拍会造成主值与阶段细分短暂撕裂。
4. **7 张等宽卡片缺角**：7 为质数，等宽网格在宽屏 4 列（`4+3`）与窄屏 2 列（`2+2+2+1`）均会缺角。

## Decision

1. **宿主单点权威聚合（`src/session-timing.ts` + `stats-route.ts`）**：
   - 在 `ExecutionTimingSummary`（[wire.ts](../../../src/wire.ts)）中统一输出 `llmMs`、`toolMs`、`ttftMs`、`decodeMs`、`turns`、`steps`、`selfTurns`、`wallMs`、`activeTurnCount`、`contributingSessions`、`missingSessions`，随 `fields=session` / `fields=full` 与全局会话榜 `SessionUsageRow` 下发，**不包含在 `fields=chip` 中**以保持 composer 胶囊轻量；自 2027-01-02 起亦支持按时间窗口裁剪与零盘读选项并打通账单分享、CSV 导出与 Agent 工具（详见 [SessionTimingStore 全链路打通](2027-01-02-session-timing-ecosystem-bridge.md)）。
   - 宿主新增 [SessionTimingStore](../../../src/session-timing.ts)：基于现有 `isOwnSessionEvent` / `inheritedEventCount` / `session/end-seed { inherited: true }` 跳过 fork 继承前缀，并排除 `isImportedHistoryEvent` 导入历史，与同排请求数/费用/总 token 保持严格一致的所有权口径。
   - 缓存采用有界纯内存 LRU（上限 256 个会话），通过实时 `session/event` 增量推进、冷会话首次查询按需通过 `sessionPersistence.open(id, 'read')`（优先 `inheritedEventCount` 切片读并在 `finally` 关闭句柄）惰性回填，不写盘、不膨胀 `sessions.json`、不涉及数据目录迁移。
   - 离线或异常崩溃日志中的悬空 `turn/start` 以该会话最后一条真实事件的 `event.time` 封口，仅在宿主确认会话处于进程内活跃 open turn（优先读取 `ctx.agents.turnBoundaryOf`，回退本进程事件追踪）时才向 `asOf` 外推，避免数天前崩溃的旧会话显示虚假超长耗时。
   - 含子会话范围（`scope === 'tree'`，含 `subagent` 与 `side` 对话）下，阶段耗时与轮次全树累加，实际用时对子树全部 `[turnStart, turnEnd]`（含活跃轮次 `[openTurnStart, asOf]`）求**区间并集**，并附带 `selfTurns` 供浮层拆分本会话与子会话轮次。
2. **跨 2 列实际用时宽卡与展示期不变量（`src/client/session-stats.ts`、`src/client/UsageView.tsx`）**：
   - 第 7 卡片采用跨 2 列（`grid-column: span 2`）布局：主值直接展示官方胶囊未提供的**「实际用时 / Elapsed time」**，顶行右侧附带弱化副标 `累计 XX`，主值右侧内嵌连续圆角胶囊进度条及单行紧凑摘要（`模型 XX · 工具 YY` + 并行 `重叠 XX`）；无工具调用时自动切换为 `首字 XX · 输出 YY`。
   - 进度条轨道与四段色彩与下方上下文体检 [ContextHealthCard.module.css](../../../src/client/ContextHealthCard.module.css) 保持 100% 一致：等待首字同 `.segChat`（`light-dark(#0284c7, #38bdf8)`）、模型输出同 `.segReasoning`（`light-dark(#7c3aed, #a78bfa)`）、其他模型同 `.segSystem`（`light-dark(#64748b, #94a3b8)`）、工具调用同 `.segTools`（`light-dark(#d97706, #f59e0b)`），并由 `dashboard-layout.spec.ts` 锁死一致性。
   - `buildExecutionBreakdown` 在展示期对 `ttftMs` / `decodeMs` 以 `llmMs` 为上界单调截断，保证即使发生时钟回拨/NTP 校时，4 分段之和仍严格恒等于 `llmMs + toolMs`（不影响独立 TTFT / 速度卡的原始分子分母）；`otherLlmMs === 0` 时省略「其他模型」行。
   - 浮层复用插件共有的 [HoverHint](../../../src/client/HoverHint.tsx) 直接包裹卡片根节点（无额外 wrapper 破坏网格），展示 4 分段明细、实际用时（打开且 `activeTurnCount > 0` 时启动局部 1s 定时器，以 `wallMs + (performance.now() - snapshotReceivedAt)` 递增，关闭即销毁）、语义化差值（「并行重叠 XX」/「含压缩/重试等 XX」）以及「对话轮次」（`X 轮 · Y 步`，`tree` 模式下拆出 `本会话 / 子会话`），底部单行注释说明工具叠加与去重口径。
   - 仅当旧宿主未返回 `executionTiming` 且处于非下钻本会话（`scope === 'session' && focusId === sessionId`）时降级回退到 `liveStats`，此时标题诚实切换为「累计耗时 / Cumulative time」并隐藏实际用时行；下钻子会话绝不复用父会话 `liveStats`。
3. **4×2 头部布局与对称断点（`src/client/UsageView.module.css`）**：
   - 保持 `.kpiBand` 左 `.cards` 右 `TokenMixCard` 的最小 DOM 结构，`.cards` 宽屏改为 `repeat(4, minmax(0, 1fr))` + `grid-auto-rows: 1fr`（上排 4 卡，下排 2 卡 + 跨 2 列实际用时卡），右侧 `TokenMixCard` 借助 `align-items: stretch` 自然跨两行，内部 `.tokenMixList` 升级为 2×2 网格并展示各桶占比。
   - 容器断点收敛：`<= 960px` 时 `.kpiBand` 折为单列（`.cards` 维持 `4 + (2 + 2宽)`，`TokenMixCard` 折至下方单行通栏）；`<= 540px`（对齐 `NARROW_TREND_BREAKPOINT`）时 `.cards` 直接折为 2 列，第 7 卡 `span 2` 自然占满第 4 行整行，彻底移除原 `720px` 的 3 列规则；同步更新 7 卡骨架屏（第 7 张同步 `span 2`）与 `costCardWithPeak` 隐藏图标断点（`541–640px` 与 `<= 320px`）。

## Alternatives considered

- **独立新增第 8 张「对话轮次」卡片凑 8 卡等宽**：DSH 原生输入框底部胶囊已常驻展示「X 轮 Y 步」，独立占一张与费用/总 token 同级的大卡信息密度偏低；改为第 7 卡跨 2 列内嵌进度条并将轮次/步数收进耗时浮层，零凑数且全断点满格。
- **插件注册自定义 `sessionProjection` 追踪墙钟**：需要额外引入 `zod` 与 `@deepseek-ai/dsh-session-projection` 依赖（当前插件仅用 `schemastery`），会向宿主全局 SQLite `session_projcache` 写入插件私有行且卸载后残留，对安装前的历史冷会话仍需回填扫描，且难以在不膨胀状态的前提下为 `tree` 范围保留多会话原始区间并集。
- **单会话前端直接拼装 `liveStats` + 宿主墙钟**：在每次 `step/end` 时会因 WS 投影与 250ms HTTP 防抖错拍造成短暂数值撕裂，且在 fork 会话上因 `liveStats` 含继承前缀、宿主墙钟不含继承前缀而产生虚假并行重叠；同时仍需为下钻子会话和 `tree` 范围另写一套宿主聚合，维护两套路径得不偿失。
- **将 turn 区间持久化进 `sessions.json`**：几千个历史会话的明细区间数组会显著膨胀 `sessions.json` 并牵连全量加载与目录迁移；会话用量页每次仅查看单个会话或其子树，有界内存 LRU + 惰性单次读盘已满足低延迟需求。
- **在 `tree` 范围下隐藏耗时卡片或仅显示本会话**：违背 scope 切换的全局一致心智；改为阶段耗时全树累加 + 实际用时区间并集 + 明确重叠注脚，既保留全树工作量视角又给出无重叠的真实忙碌时长。

## Consequences

- 代价：
  - 进程重启后首次打开某个历史冷会话的「用量」页时，会按需执行一次只读会话日志扫描（受 6 路并发限流与 `inheritedEventCount` 切片读约束，随后命中内存 LRU）。
  - 本期范围限定在 Web `UsageView`（含右侧栏 `rail` 停靠模式），`src/dsh-go/` 原生概览面板暂不同步扩展。
  - 在普通 fork 会话上，由于采用与费用/请求一致的仅本分支口径，耗时与轮次会小于 DSH 原生全日志 `sessionStats` 投影的累计值。
- 换来：
  - 头部 7 张 KPI 卡片共享同一所有权边界与同一 `asOf` 快照切面，单会话、下钻子会话与含子会话（含侧边对话）完全零撕裂、零父数据泄漏。
  - 零新增第三方运行时依赖、零宿主缓存表污染、零磁盘 schema 迁移负担。
  - 宽屏、中屏与窄屏（含右侧栏）全部满格零缺角，进度条视觉语言与下方上下文体检完全统一，悬浮明细复用既有 `HoverHint` 体系且关闭时零定时器开销。
