# DR: 单会话运行时上下文健康监控与三维正交体检模型

Status: implemented

## Problem

在长程工具调用（Tool-use）会话中，单会话 `Usage` 页原有的 6 张账单卡、4 桶 Token 分布条和实时请求池只回答了“已经花了多少钱”，但没有回答开发者在运行时的三个关键决策问题：当前上下文是否因为前缀抖动产生额外全价重算、是否存在超龄滞留工具输出持续交租（Space-Time 滞留税），以及此刻执行 `/compact` 需要续聊多少轮才能回本（或刚完成的压缩是否产生了工作集缺页返工）。

与此同时，插件必须满足三项工程约束：
1. 与社区插件 `dsh-context` 严格互补，不重复造全文内容浏览器，绝不在 UI 或持久化文件中留存工具输出正文。
2. 避免静态魔法数字在短会话中的误报（例如 4 轮内读取单个 45K 热文件、工具占比 72% 且首轮 0% 缓存拉低均值的高效问答），并消除加权 100 分制的“补偿谬误”。
3. 零侵入单会话 `Usage` 页既有首屏结构（6 卡、4 桶条、趋势图、模型明细与请求池冻结列），且流式生成阶段零重算。

## Decision

> [!NOTE]
> 本决策中的默认无条件启用方式已于 2026-11-29 由 [DR: 上下文体检（单会话与全局分析）作为 Beta 功能默认关闭](../implemented/2026-11-29-context-health-beta-opt-in.md) 部分取代：单会话上下文健康监控改为通过插件设置「上下文体检（Beta）」控制，默认关闭，开启后生效。

> [!NOTE]
> 本决策中的 `ContextCompositionSnapshot` 四桶构成设计已于 2026-12-05 由 [DR: 上下文构成二级细拆（系统提示 / 工具定义 / 对话 / 注入 / 摘要）](../implemented/2026-12-05-context-composition-breakdown.md) 部分取代：四个必填桶保持兼容不变，新增可选 `systemPromptTokens` / `toolsDefTokens` 细拆桶与顶层可选 `breakdown`；持久化的 `ContextHealthRollupSummary` 不受影响。

> [!NOTE]
> 本决策中“体检完全托管在主插件 `token-usage` 且仅限旁路只读观测”的边界已于 2026-12-07 由 [DR: 上下文体检子组件化、主动压缩协同与全链路透明化观测（Beta）](../implemented/2026-12-07-context-health-subcomponent-and-active-compaction.md) 部分取代：上下文体检与新增的根主会话主动压缩能力（均默认关闭）抽离至包内独立子组件 `token-usage-context-health`，通过单向 `ctx.tokenUsageCore` 解耦；既有三维正交 UI 体检模型、系统提示禁改写及禁止工具期调用 `compactNow` 的约束保持不变。

> [!NOTE]
> 本决策中维度 1（前缀局部性）“固定以 5 分钟静默间隔排除自然 TTL 过期”的阈值规则已于 2027-01-02 由 [DR: 缓存存活曲线与上下文体检、主动压缩及压图台账生态打通](../implemented/2027-01-02-cache-survival-context-health-bridge.md) 部分取代：现优先使用按 `(provider, model)` 拟合出的真实 `missFromMs`（无足够样本时优雅回退默认 5 分钟），并同步识别零损压缩窗口（`painlessCompactionWindow`）。

在 `dsh-token-usage` 中落地单会话运行时上下文健康监控（Step 1）及面向未来全局看板的 6 标量 Rollup 契约：

1. **纯函数三维正交计算引擎（`src/context-health.ts`）**：
   - **维度 1 · 前缀局部性（Locality）**：自动剔除会话首轮、`compaction/end` 或 `compaction/prune` 后首轮、`provider/model` 切换后首轮以及与上一轮间隔超过 5 分钟的自然 TTL 过期轮次，仅对连续稳态轮次计算前缀留存率与缓存失效差价（`CacheWasteCost`，按 `cacheWriteTokens` 与未缓存 `inputTokens` 分别核算溢价）。
   - **维度 2 · 工作集腐烂（Rot，默认 $\tau = 3$ 轮用户对话，可配置 $[1, 10]$）**：仅扫描最后一次成功 `compaction/end` 之后仍存活于当前 Surface 中的工具结果；以真实人类对话轮次（`user/message` 且 `source.kind === 'user'`，过滤系统上下文注入与压缩检查点）判定是否超出热工作集宽限期，单节点 `compaction/prune` 裁剪保留原进入轮次；超出宽限期后按之后实际跟随的模型请求次数与缓存读基准单价（与 `CacheWasteCost` 严格正交、避免双重计费）累计客观「重读费」（`StaleDragCost`），暴露脱敏截断（≤180 字符）目标摘要、总数 `staleCount` 与最多 Top 10 元数据（UI 默认展示前 3 项，可按需展开更多并透传 `callId`/`seq` 先 `loadThrough` 再跳转至宿主官方 Trajectory 详情抽屉）。
   - **维度 3 · 水位压力、压缩回本与缺页审计（Pressure & Break-Even）**：对齐 `dsh-compaction-basic` 的有效触发上限 $T_{\text{trigger}}$，基于 CapEx/OpEx 计算压缩盈亏平衡轮数 $N_{\text{be}}$；对会话内每次成功压缩滚动计算真实净收益，并比对压缩前 10 轮与压缩后前 3 轮的只读文件路径交集检测工作集缺页（Page Fault）。
   - **四步严格保序合成**：独立判定三轴 → 木桶短板聚合（`max`）→ 仅当真实高水位（$U_{\text{eff}} \ge 0.75$）叠加缓存失稳时乘数升级为 `critical`（低水位缺页不误升）→ 显著性门控（无缺页且稳态轮数 $< 6$、水位 $< 40\%$、已定价且可挽回浪费低于币种门槛时静默压制告警为 `ok`；未定价结构告警不被吞掉，原本健康的短会话保留 `triggerReason = 'healthy'`）。
   - **未定价优雅降级**：定价不可靠或未定价时所有金额字段严格为 `null`（不产生 `NaN`），容量、水位、稳态留存率、滞留轮数与缺页审计继续正常产出。
2. **Host 侧按需投影、LRU 缓存与 6 标量持久化（`src/context-health-service.ts`、`src/rollup.ts`、`src/stats.ts`、`src/session-meta.ts`、`src/stats-route.ts`、`src/index.ts`）**：
   - 优先特征探测宿主 `tokenMeter` / `sessionProjections.snapshot(session, ['contextPressure', 'contextBreakdown'])` / 生效 `compaction` 配置（按活 Agent 隔离 Preset 域 → 冷会话 Preset 声明 → Host 全局 `compaction` 逐级解析，详见 [DR: 跨 Preset 隔离域与多级优先级的压缩策略解析](../implemented/2026-12-01-preset-scoped-compaction-policy-resolution.md)）；缺失时降级读取会话持久化日志或 `sessionQuery.readSurface` 并标记 `composition.source = 'heuristic-fallback'`。
   - 使用 50 会话上限的 `(sessionId, lastSeq, configFingerprint, policyFingerprint)` 内存 LRU 缓存，流式 `delta` 期间零重算；仅在 `assistant/message` 结算、`compaction/end` 或前端 `fields=session` 拉取且序列号或生效策略指纹变化时计算。
   - 结算时将 6 个轻标量（`peakContextTokens`、`avoidableWaste`、`prefixRetention`、`staleDragCost`、`effectivePressure`、`healthLevel`）经严格白名单清洗后落盘至 `sessions.json` 与 `rollup.json`（与 `stats.ts` 共享按目录串行锁 `withRollupLock` 且采用唯一临时文件原子替换），物理隔离工具正文。
   - `contextHealth` 快照仅随 `fields=session` 返回，不膨胀 `chip` 与全局 `whole` 响应；其中的 `ContextCompositionSnapshot` 携带可选 `compactionThresholdRatio?: number`（旧快照缺省按 `0.8` 解释），自 2026-12-05 起另带可选 `systemPromptTokens` / `toolsDefTokens` 细拆桶与顶层可选 `breakdown`（见 [DR: 上下文构成二级细拆（系统提示 / 工具定义 / 对话 / 注入 / 摘要）](../implemented/2026-12-05-context-composition-breakdown.md)），`src/context-health.ts` 抽取 `explainCompactionTriggerTokens` 纯函数供 `computeCompactionTriggerTokens` 与客户端悬浮说明共享同一算术真源。
3. **Client 单会话 `Usage` 页三处零侵入增强（`src/client/ContextHealthCard.tsx`、`src/client/RequestPool.tsx`、`src/client/UsageView.tsx`、`src/client/locales.ts`）**：
   - 顶栏右侧轻量健康胶囊（冷会话隐藏，`ok` 态低对比静默，`scope=tree` 标明主会话快照，点击平滑滚动至 `#context-health-section` 并自动展开三维诊断）。
   - 实时请求池 `Compaction` 行尾挂载可点击的「真实 ROI + 缺页审计」徽章及原地展开详情行，不破坏既有 12/13 冻结列宽。
   - 「上下文负担与健康」完整卡片独立置于实时请求池下方、子会话表之前，全部复用 DSH `--dsw-alias-*` CSS 变量与 `zh`/`en` 双语词条。

## Alternatives considered

- **加权 100 分健康评分制**：将缓存命中、体积占比、增速加权为一个 0–100 总分。输在“补偿谬误”——严重单项问题（如数百 K 陈旧日志持续交租或高水位叠加前缀失稳）容易被其他高分项平均掩盖，导致用户看不出应该采取什么具体行动。
- **流式 delta 实时重算上下文快照**：在每个流式分片刷新 Surface 估算。输在性能开销——长会话高频扫描事件与 Surface 会阻塞主线程，而流式增量并不会改变上一轮已结算前缀的财务诊断结论，因此采用 `settled`/`compaction/end` 驱动 + `(sessionId, lastSeq)` LRU 缓存。
- **在插件内内置工具全文浏览器或主动触发自动压缩**：输在定位重叠与推理侵入——全文透视已由 `dsh-context` 深度覆盖，主动改写 System Prompt 或触发 `compactNow` 会破坏本插件纯旁路观测的工程边界。

## Consequences

- **所得**：单会话 `Usage` 页在保持原有首屏账单与请求池零侵入的前提下，提供具备财务可解释性的三维上下文诊断、压缩盈亏平衡与缺页复盘能力；6 标量 Rollup 契约已提前落盘，后续扩展全局问题会话看板无需迁移历史格式。
- **代价**：新增纯函数引擎、Host 投影服务与独立客户端卡片模块，并在请求结算与 `compaction/end` 时增加一次受 LRU 保护的异步投影计算与元数据写入；离线会话或旧版宿主缺少官方 `tokenMeter` 投影时会回退到字符启发式估算并在 UI 显式标注。
