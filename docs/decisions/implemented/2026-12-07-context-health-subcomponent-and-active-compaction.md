# DR: 上下文体检子组件化、主动压缩协同与全链路透明化观测（Beta）

Status: implemented

## Problem

在 [单会话运行时上下文健康监控与三维正交体检模型](../implemented/2026-11-28-session-context-health-model.md) 与 [上下文体检 Beta 默认关闭](../implemented/2026-11-29-context-health-beta-opt-in.md) 落地后，长程自治 Agent 工具调用场景仍存在五方面本质局限：

1. **纯旁路观测无法在语义边界闭环干预“上下文腐烂（Context Rot）”**：当长程主会话连续执行数十步工具调用并进入预警（`warn`）或警报（`critical`）区间时，模型既看不到当前水位、滞留工具税与盈亏平衡轮数（$N_{\text{be}}$），也没有可自主触发的压缩工具，只能被动等待宿主 `@deepseek-ai/dsh-compaction-basic` 在固定阈值 $T_{\text{trigger}}$ 上发起内容盲的机械剪枝或压缩。
2. **既有体检 `rot` 轴在单 Turn 自治长循环下存在监测盲区**：UI 体检模型按跨真实人类用户回合 `stayedUserTurns > tau`（默认 $\tau = 3$）定义滞留；单次用户请求触发连续 30–50 步工具循环时 `stayedUserTurns` 恒为 0，导致 `rotRatio` 归零。
3. **零宿主侵入下调用宿主压缩存在严格隔离、缓存与事件区分约束**：
   - 工具 `execute()` 内同步调用 `compactNow()` 必抛 `busy`，同步调用 `compactRegion()` 会破坏工具配对平衡与 surface 不可变性；Web/Desktop 模式下 `compaction-basic` 位于 Agent Preset 的 `isolate` 隔离组内，根 `ctx.get('compaction')` 恒为 `undefined`；宿主 `toolResultPruner.pruneSession()` 缺乏近期保护窗，盲目调用会裁断刚读取的核心文件。
   - 宿主 `compactPressure` 触及阈值时会先跑无模型工具结果剪枝（`compaction/prune`），同样递增 `surface.replaceGeneration`；仅凭 `replaceGeneration` 无法区分“宿主已完成摘要压缩（`compaction/end`）”与“宿主仅做机械剪枝”，容易吞掉模型已登记的压缩意图并掩盖剪枝事实。
   - 插件重载或 profile 对账导致 fiber 卸载再挂载时，若对已挂过工具的热会话一刀切套用“延迟至下次压缩再改工具表”，反而会把瞬时卸载坐实为 `tool-removal` 永久缺口。
4. **提醒后缺乏模型显式“否决”通道与全链路可观测性**：若只有“调用压缩”与“静默未调用”二态，既无法区分模型“合理暂缓”与“纯文本收尾/无视”，也无法让用户在 Chat 对话流、单会话趋势/实时请求以及全局上下文体检面板中看清提醒、决策与压缩收益的完整因果链。
5. **体检与写干预能力耦合在只读账单主入口中**：参照 [额度查询拆分为包内可关闭子组件](../implemented/2026-12-02-quota-subcomponent.md)，主组件 `token-usage` 需保持只读记账与统计的最小权限边界，而涉及 `compaction`、`tools` 与 `agent/pre-step` 的能力应拆分为可一键关闭的独立包内子组件，且绝不能引入 Cordis 双向 `inject` 死锁。

## Decision

> [!NOTE]
> 本决策第 4 项中“保持既有 UI 跨用户回合 $\tau = 3$ 体检口径不变、仅在主动压缩门控层单独计算单 Turn 步龄腐烂”的边界已于 2026-12-10 由 [DR: 将双时钟工具滞留模型统一回核心上下文体检引擎与 UI](./2026-12-10-unify-dual-clock-rot-into-context-health.md) 取代：单 Turn 步龄时钟已下沉统一至 `src/context-health.ts` 核心引擎与 `ContextHealthCard` 展示，消除实时请求提醒与上下文健康卡片的口径割裂。

在不修改 DSH 宿主源码的前提下，将**上下文体检**与**学术驱动的主动上下文压缩协同机制（Beta）**抽离为包内独立、默认启用的 Cordis 子组件 `token-usage-context-health`，完成以下六项协同设计：

1. **包清单与单向无环解耦（`cordis.patch.yml`、`package.json`、`locale/context-health/{zh,en}.json`、`src/context-health/contract.ts`、`src/index.ts`、`src/context-health/plugin.ts`）**：
   - `cordis.patch.yml` 新增默认启用的 `token-usage-context-health`（`@laoyuehanni/dsh-token-usage/context-health`），`package.json` 导出 `./context-health`、`./context-health/locale/*.json` 与 `./context-health/icon`。
   - 主组件 `token-usage` 独立启动并发布单向 Cordis 服务 `ctx.tokenUsageCore`（包含会话级同步内存热账单缓存 `getSessionLiveRecords` 以消除 `UsageLog` 异步落盘导致的 `pre-step` 滞后一步竞态、定价/币种/流式态读取、`persistSessionContextHealth`、`getLegacyContextHealthConfig` 以及 `registerContextHealthProvider` / `onInvalidated` 扩展点）。
   - 子组件 `token-usage-context-health` 单向 `inject = ['tokenUsageCore']`，通过 `ctx.effect()` 注册 `ContextHealthProvider` 与协调器，并向 `settings` 声明 `{ auto: false }` 将表单统一收口至主插件设置卡；关闭或卸载子组件后立即清理所有工具句柄、解除 `agent/pre-step` 监听并无损退回纯账单态。
   - 若子组件未显式配置 `contextHealthEnabled` 而主组件存在旧 `contextHealthEnabled: true`，启动时自动继承旧值并输出迁移日志；新配置保存一律写入 `token-usage-context-health` 命名空间。

2. **统一 Beta 开关与前置依赖真值表（`src/context-health/contract.ts`、`src/context-health/plugin.ts`、`src/client/card-form.ts`、`src/client/TokenUsageCard.tsx`）**：
   - 在 `token-usage-context-health` 命名空间声明 `.volatile()` 配置 `contextHealthEnabled`（默认 `false`）与 `activeCompaction` 统一主开关 `enabled`（默认 `false`），同时向后兼容解析旧拆分字段 `toolEnabled` / `advisoryEnabled`（`enabled` 存在时以 `enabled` 为准，保存时同步写入 `{ enabled, toolEnabled, advisoryEnabled }`），以及 composition-only 阈值覆盖 `contextHealth` 与 `activeCompactionPolicy`。
   - 运行时严格执行前置依赖：$\text{EffectiveHealth} = E_{\text{sub}} \land E_{\text{ch}}$、$\text{EffectiveTool} = \text{EffectiveHealth} \land E_{\text{tool}}$、$\text{EffectiveAdvisory} = \text{EffectiveHealth} \land E_{\text{adv}}$。
   - 前端 `CardForm` 双绑定 `token-usage` 与 `token-usage-context-health` 两个动态配置目标：`TokenUsageCard` 在「上下文体检」标题旁提供低调试用标签，下设单一联动复选框「允许模型主动压缩上下文（`compact_context` `defer_compaction`）」（总开关关闭时置灰禁用但保留勾选状态）；子组件被禁用时折叠为只读状态提示。

3. **根主会话严格隔离与缓存优先 Tool Catalog Stability（含重载恢复与漂移自愈，`src/context-health/coordinator.ts`）**：
   - 权威根主会话谓词为 `session.header?.origin === undefined && (session.header?.delegationDepth ?? 0) === 0`，放行普通主会话与用户手动 Fork 主会话，彻底隔离所有子代理（`origin === 'subagent'` / `delegationDepth > 0`）与旁路会话（`origin === 'side'`）。
   - `compact_context` 与 `defer_compaction` 成对通过 `agent.ctx.inject(['tools'], ...)` 仅注册于根主会话的局部工具域，严禁注册至全局 `ctx.tools`。
   - **冷/热会话缓存稳定策略**：
     - 冷主会话（`requestHeader() === undefined`）随开关切换即时增删工具；
     - 已预热缓存的活跃主会话热关闭时不立即摘除 Schema（避免触发 `request/header (reason: 'change')` 与 `tool-removal` 击穿热前缀缓存），改为置 `softDisabled = true` 软禁用（调用返回 `{ status: 'disabled' }`），待下次真正摘要压缩提交边界或会话销毁时释放；
     - 从未挂过该工具的热会话首次热开启延迟至下次摘要压缩重建边界补挂；
     - **重载恢复**：插件重载或 profile 对账后，`syncAgentToolRegistration()` 对无本地句柄的热会话检查 `session.requestHeader()?.tools` 是否已包含 `compact_context`——为真说明重载前已挂载，在 `mount()` 阶段即立即补挂（早于下一轮 `ToolStep.capture()`），避免坐实 `tool-removal` 缺口；
     - **运行期漂移自愈**：`SessionToolHandle` 跟踪 `settled` 状态，`handlePreStep()` 入口对本地句柄漂移丢失注册的根主会话执行兜底恢复；因宿主 `ToolStep.capture()` 先于 `agent/pre-step`，当步补挂后该步提醒保守按 `toolAvailable === false` 渲染，自下一步起恢复为 `true`。

4. **学术驱动的双时钟腐烂、双正交门控、显式否决冷却与防抖 FSM（`src/context-health/active-compaction-policy.ts`）**：
   - **理论基础**：吸收 `SelfCompact`（[arXiv:2606.23525](https://arxiv.org/abs/2606.23525)）免训练四准绳（C1 闭环单元、C2 可无损归约、C3 实质进展、¬N1 非卡死抑制）与尾部追加前缀复用、`Focus`（[arXiv:2601.07190](https://arxiv.org/abs/2601.07190)）锯齿周期提醒、`Context Has a Price`（[arXiv:2611.22238](https://arxiv.org/abs/2611.22238)）前缀缓存经济学守卫、`Context Rot`（[arXiv:2606.29718](https://arxiv.org/abs/2606.29718)）提前介入原则与 `FoldAgent`（[arXiv:2510.11967](https://arxiv.org/abs/2510.11967)）子任务边界折叠，并吸收 Anthropic `clear_at_least` 与 Anti-Anxiety Framing 实践。
   - **双时钟补盲**：保持既有 UI 跨用户回合 $\tau = 3$ 体检口径不变，在主动压缩门控层额外计算单 Turn 步龄腐烂 $R_t^{\text{step}}$（默认 $\tau_{\text{step}} = 10$ 步、单条 $\ge 500$ tokens、阈值 $0.45 / 0.65$），归因 `intra-turn-step-rot`；取较高严重级生效。
   - **可操作归因白名单**：放行 `axis-pressure`、`axis-rot`、`intra-turn-step-rot`、`multiplier-pressure-x-locality` 与 `host-prune-only`，屏蔽 `compaction-page-fault` 与低水位单独 `axis-locality`。
   - **物理下限 × 经济 ROI 双正交门控**：无论是否定价、`warn` 或 `critical`（含 `host-prune-only`），均强制要求可压缩量 $C_t^{\text{est}} \ge 8{,}000$ 且占比 $\ge 20\%$（$\mathcal{G}_{\text{phys}}$）；常规 `warn` 另叠加经济可行域判据 $\mathcal{E}_{\text{warn}} \iff (P_t \ge 0.65) \lor (N_{\text{be}} = \text{null}) \lor (N_{\text{be}} \le 12)$。
   - **防抖、显式否决冷却、升级击穿与熔断**：$K_{\text{post}} = 6$、$K_{\text{fail}} = 4$、$K_{\text{warn}} = 10$、$K_{\text{crit}} = 4$、$K_{\text{decline}} = 6$、$M_{\text{ign}}^{\text{warn}} = M_{\text{ign}}^{\text{crit}} = 3$；模型调用 `defer_compaction` 后进入独立延后冷却（`suppressionReason: 'decline-cooldown'`）；`warn → critical` 升级允许击穿 `warn` 冷却、延后冷却与忽略熔断（保底 $t - t_{\text{cmp}} \ge 2$）；通过单趟 `extractSessionContextFacts` 在重启/恢复时重建历史压缩与提醒锚点。

5. **极简双工具契约、反焦虑提醒与 `await next()` 后置事件区分事务（`src/context-health/compact-tool.ts`、`src/context-health/defer-tool.ts`、`src/context-health/coordinator.ts`）**：
   - **`compact_context`（极简契约）**：声明 `isConcurrencySafe: () => false`，仅保留 `reason`（1–240 字符，超长自动软截断而不报错）与 `retain_recent: 'normal' | 'aggressive'`（默认 `'normal'` 保留末尾 ~16% 近期窗口避免缺页重读；`'aggressive'` 在阶段彻底切换或大块只读输出已消化后折叠全部历史）。因为宿主 `summarizer.ts` 本身重放完整历史生成 8 章节摘要，工具不设 `preserve_notes` 避免重复总结与输出 Token 浪费；执行期仅校验并登记 `pendingIntent`，返回前瞻自洽结果。
   - **`defer_compaction`（独立并发安全否决工具）**：声明 `isConcurrencySafe: () => true`，仅接收简短 `reason`（Prompt 引导中文 ≤ 10 字 / 英文 ≤ 6 词，代码 120 字符超长软截断），允许模型在继续执行其他业务工具的工作步中**并行顺手**延后压缩，零额外 LLM 轮次；同时在提醒正文中明确约定：**当本步将直接输出纯文本最终回复（无其他工具调用）时，不要调用 `defer_compaction`**。
   - **反焦虑 `<system-reminder>` 载体**：在 `agent/pre-step` 中仅追加至 `decision.messages` 末尾，采用 `{ kind: 'token-usage-context-advisory', form: 'notice', summary: boundContextSummary(...), advisory: ContextAdvisorySourceMeta }` 结构，不含工具正文或恐慌倒计时，并根据 `isToolVisibleForAgent(agent)` 动态切换含工具指引与 Advisory-Only 文案。
   - **`await next()` 后置判定与宿主纯剪枝事件区分（`inspectHostPreStepCompaction()`）**：
     - 监听以 `{ prepend: true }` 注册但严格先 `const decision = await next()`，遇到 `reject` 或 `signal.aborted` 原样返回；
     - `next()` 前后同时记录 `genBefore` 与 `seqBefore = session.seq`；若 `replaceGeneration` 递增，扫描新增事件：出现无错 `compaction/end` → 判定 `hostSummarized = true`，消费挂起意图、重置冷却并兑现延迟工具目录变更，零双重压缩；仅出现 `compaction/prune` → 判定 `hostPrunedOnly = true`，仅清健康快照缓存，不重置冷却、照常执行已登记的 `pendingIntent`；
     - 若纯剪枝时无 `pendingIntent`，插件不强行同一步二次压缩，而是在满足物理下限（`physical.passesGuard`）的前提下绕过普通冷却发送 `host-prune-only` 剪枝提醒，并按剪枝后残余压力分级：残余压力 `< 70%` 且双时钟均 `ok` 时降级为 `warn`，仍处于高位或非健康态时保持 `critical`。
     - 常规执行挂起压缩时，经 `resolveAgentScopedService(ctx, agent, 'compaction')`（`agentPresets.serviceFor` → `agent.ctx.get` → `ctx.get`）计算工具配对平衡区间 `[start, end]`（跳过 `system/message` 及未来 `recallable-compaction` 冻结索引存根）并调用 `compactRegion(start, end, agent, signal)`；成功静默无冗余消息，仅失败/跳过时附极简纠偏 `notice`。
   - **重试宽限与准确结算**：监听 `assistant/message` 中的 `compact_context` 调用并配合 `onArgsRejected` 为挂起提醒提供 1 步重试宽限，避免参数校验报错被误记为 `ignored`；`turn/end` 时若最后一步 `assistant/message` 无工具调用（纯文本最终回复），将挂起提醒结算为 `turn-ended` 并回退预先递增的 `consecutiveIgnored`，绝不误报未响应。

6. **独立交互台账 `context-advisories.jsonl`、三处全链路透明化与空闲一键 `/compact`（`src/context-health/advisory-log.ts`、`src/migrate.ts`、`src/client/CompactionToolRows.tsx`、`src/client/RequestPool.tsx`、`src/client/TrendChart.tsx`、`src/client/ContextHealthCard.tsx`、`src/client/GlobalContextHealthPanel.tsx`）**：
   - 在插件数据目录新增独立追加台账 `context-advisories.jsonl`（纳入 `migrate.ts` 迁移白名单），物理隔离于计费分片 `usage-*.jsonl`。按提醒 `id` 追踪完整生命周期：`pending` → `accepted`（含压缩后回填 `compactionStatus` 与 `savedTokens`）/ `declined`（含 `reason` 与 `cooldownSteps`）/ `ignored`（继续发起工具调用却未回应时结算）/ `turn-ended`（纯文本收尾终态，不计入 `ignored` 与采纳率分母）/ `advisory-only`（仅提醒无工具态，不计入采纳率分母）。
   - **对话流程页面（Chat）**：
     - 客户端在确认宿主声明 `conversation.chat.node` 插槽后，通过 `uiConversation.events.register` 以 `exclusive: true` 仅在 `chat` 目标下认领 `token-usage-context-advisory` 事件（Trajectory 保持原样），用多语言 24px 折叠行 `ContextAdvisoryNodeView` 渲染分级提醒与关键指标（同时兼容历史老事件正则兜底解析，展开后默认折叠发给模型的原始提示原文）；
     - 通过宿主 `tool.call.toolview` 官方插槽为 `compact_context`（保留对历史会话旧 `preserve_notes` 的只读兼容展示）与 `defer_compaction` 注册 24px 原生韵律专属折叠行（旧宿主自动降级至 `presentCall`/`presentResult`）。
   - **单会话「用量」Tab**：将交互记录锚定至对应主请求，在趋势图基线事件轨按需显示 3 类标记（`■` 已同意、`□` 已否决、`○` 未响应/中性终态）与悬浮明细；在「实时请求」最新请求卡片与历史表中复用 `colSpan` 伴随行内联嵌入。在上下文健康卡片底部，当底部建议明确提示 `/compact`（`axis-pressure`、`multiplier-pressure-x-locality`，或压力 ≥ 40% 的 `axis-rot`）、且当前主会话彻底空闲（无运行中/排队/在途请求、快照非 `isStreamingStale`、非子代理视角）时，提供一键「立即压缩」按钮，调用宿主原生 `session.command('/compact')` 并在完成后刷新用量页；对话进行中时隐藏按钮防误触。
   - **全局「上下文体检」Tab**：随顶部日期与项目/模型筛选联动，展示「主动压缩协同记录」4 项汇总 KPI（总提醒、同意数与采纳率、明确否决、累计释放）与可按决策筛选、支持会话跳转的交互明细表。

## Agent Loop 介入全景

下图与分阶段清单汇总了 DSH 宿主 Agent Loop 完整执行链中，`token-usage`（主组件，记账/预算/只读观测）与 `token-usage-context-health`（子组件，工具挂载/步间压缩/分级提醒/台账记录）的所有介入点、执行顺序与隔离边界。

![DSH Agent Loop 插件介入闭环](../../images/agent-loop-plugin-hooks.svg)

### 各介入点权责与读写边界速查

| 阶段 / 宿主钩子 | 所属组件 | 作用范围 | 读写性质 | 核心动作 |
|---|---|---|---|---|
| `mount()` / `agent/created`（`serial`） | `token-usage-context-health` | 仅根主会话 | 写工具目录 | 经 `agent.ctx.inject(['tools'])` 成对注册 `compact_context` 与 `defer_compaction`；重载时若 `requestHeader().tools` 已含该工具则立即补回，从未挂过热会话延至压缩边界 |
| `loader/volatile-update` | 主组件 + 子组件 | 全局 / 存活 agent | 更新配置态 | 刷新定价/预算/体检缓存；热关闭主动压缩仅置 `softDisabled = true` 保留 Schema 保护 KV-Cache |
| `agent/pre-step`（`prepend: true`） | `token-usage-context-health` | 仅根主会话 | 步间压缩 / 末尾追加 `notice` | 先 `await next()` 尊重宿主门禁与压缩；按新增事件区分宿主摘要与纯剪枝；执行挂起 `compact_context` 并回填 `savedTokens`；尊重 1 步重试宽限；纯剪枝后不强压而是按残余压力分级提醒，常规路径走双时钟与双正交门控 |
| `llm/stream`（waterfall） | `token-usage` | 主/子代理拦预算；旁路记账 | 同步硬拦 / 旁路观测 | `budget guard` 拦截超预算主/子会话流（放行 `compaction` 与 `aux`）；`requestObserver` 记录耗时与实际路由；`aux recorder` 对标题/Auto Review 等旁路调用记账 |
| `compact_context` / `defer_compaction` `execute()` | `token-usage-context-health` | 仅根主会话 | 写内存意图 / 写台账 | `compact_context` 校验并登记 `pendingIntents` 延至下步 `pre-step`；`defer_compaction` 并行记录否决原因、开启 6 步延后冷却并写入 `context-advisories.jsonl` |
| `session/event` | 主组件 + 子组件 | 全会话记账；仅根主会话体检与步数 | 旁路观测与状态更新 | 主组件同步写内存热账单 `liveRecords`、异步记账并刷新健康 Rollup；子组件维护步数、识别 `compact_context` 调用宽限、记录宿主压缩锚点，并在 `turn/end` 按是否发起工具调用精确结算 `turn-ended` 或 `ignored` |
| `agent/request-error` | 宿主 `compaction-basic` | 宿主自有 | 插件不介入 | 宿主上下文溢出恢复（先剪枝再摘要并重试）保持原样，插件仅通过 `session/event` 旁路观测 |
| `agent/disposed` / `session/disposed` | `token-usage-context-health` | 已销毁会话 | 资源清理 | 结算挂起提醒、注销 per-agent 工具 fiber、清空 `pendingIntents`、`sessionMemory`、`advisoryRetryGrace` 与 `mainStepCounts` |

## Alternatives considered

- **在 `compact_context` 中保留 `preserve_notes` 交接笔记参数（含 2000/4000 字符校验或截断）** —— 淘汰。宿主 `summarizer.ts` 本身就会重放完整对话历史（复用前缀 KV 缓存）按 8 个工程章节生成高质量摘要；让主模型先手写数千字交接笔记不仅造成“同一件事总结两遍”、浪费高价输出 Token 与流式等待，硬上限校验还多次在高压时阻断正常压缩，而在 `execute()` 中截断内存副本根本改不了已写入会话流的 `tool-call` 原文（仅属假截断）。移除该参数后工具收敛为极简 `reason` + `retain_recent`，调用不到 30 tokens 且零字数报错。
- **复用单个 `compact_context` 工具增加 `action: 'compact' | 'decline'` 参数** —— 淘汰。让模型调用名为 `compact_context` 的工具表达“不压缩”存在反直觉误触发风险，且在降级视图中不如独立工具名清晰；拆出仅有 `reason` 一项参数的并发安全工具 `defer_compaction` 仅增约 70 tokens Schema，换取零误触发与并行执行。
- **强制模型在纯文本最终回复步也必须调用 `defer_compaction`** —— 淘汰。纯文本收尾步被迫调工具会额外触发一整轮高成本 LLM 请求；改为“工具工作步并行回执，纯文本收尾步免调工具且在 `turn/end` 结算为中性 `turn-ended`”兼顾回执率、零额外轮次与准确统计。
- **把 `replaceGeneration` 递增一概视作宿主已完成压缩，或在纯剪枝后同一步强制立刻补做二次压缩** —— 淘汰。前者会把宿主机械剪枝误判为成功压缩，吞掉已登记意图并掩盖剪枝事实；后者会在剪枝已击穿缓存的同一轮内强行叠加一次全价摘要重读并打断未闭环子任务。改为按新增事件精确区分 `compaction/end` 与 `compaction/prune`，纯剪枝保留挂起意图并按残余压力分级提醒。
- **插件重载后对已挂载热会话也不补挂，或对从未挂过的热会话也一律热开启补挂，或凭 `toolHistory()` 判断曾挂过** —— 淘汰。重载不补挂会让告警热会话永久失去压缩工具并坐实 `tool-removal`；全量补挂会破坏从未挂过热会话首次热开启的 KV-Cache 保护；凭 `toolHistory()` 无法区分重载丢失与先前热关闭后主动移除。以最新 `requestHeader()?.tools` 为权威判据最精确。
- **以 `priority: -1` 覆盖宿主 `conversation.chat.node` 的 `key: 'context'` 来渲染多语言提醒行** —— 淘汰。`keyed` 插槽是独占覆盖而非链式透传，会劫持并丢弃其他所有 context 节点；改用 `uiConversation.events.register` 配合 `exclusive: true` 仅针对 `target: 'chat'` 认领 `token-usage-context-advisory` 才零侵入且不影响 Trajectory。
- **在 `compact_context` 工具 `execute()` 内同步调用 `compactNow()` / `compactRegion()`，或在 `agent/pre-step` 中抢在 `await next()` 之前执行压缩** —— 淘汰。工具期同步调用必抛 `busy` 或破坏工具配对与 surface 不可变性；`next()` 前抢跑会绕过宿主 `ArchivedSessionGate` / 预算拦截并与宿主自动压缩竞态。
- **直接通过根 `ctx.get('compaction')` 获取宿主压缩服务、主动调用宿主 `toolResultPruner.pruneSession()`、修改 System Prompt 写入动态水位、或把能力留在主组件 / 使用双向 `inject`** —— 淘汰。Web/Desktop 中 `compaction-basic` 在预设隔离组内，必须经 `agentPresets.serviceFor` 三级解析；宿主 `pruneSession()` 无近期保护窗；改 System Prompt 每步击穿前缀缓存；单向 `ctx.tokenUsageCore` + `ctx.effect()` 才能守住主插件只读账单边界并根除 Cordis 死锁。

## Consequences

- **所得**：
  - 主组件 `token-usage` 彻底回归纯只读记账与成本统计边界；用户可在插件管理中一键开关 `token-usage-context-health` 子组件，老配置平滑继承。
  - 在零宿主源码侵入下，为根主会话补齐了“双时钟感知 → 物理与经济 ROI 双正交门控 → 反焦虑分级提醒 → 极简 `compact_context` / 并发安全 `defer_compaction` 协同 → `await next()` 后置平衡压缩”的完整闭环，并妥善处理重载恢复、句柄漂移自愈、宿主纯剪枝事件区分与纯文本收尾准确归因。
  - 主动压缩全链路在 Chat 对话流（多语言提醒行 + 工具专属行）、单会话「用量」Tab（趋势基线标记 + 实时请求内联伴随行 + 健康卡空闲一键 `/compact`）、全局「上下文体检」Tab 三处完全透明可观测。
- **代价**：
  - 包内 Cordis 组件增至 3 个（`token-usage`、`token-usage-quota`、`token-usage-context-health`），主插件维护有界内存热账单缓存与 `ctx.tokenUsageCore` 契约，数据目录新增轻量的 `context-advisories.jsonl` 追加文件。
  - 根主会话启用主动压缩后工具目录增加约 180 tokens 的双工具定义；从未挂过的热会话首次热开启与热关闭软禁用为保护 KV-Cache 延至下次压缩边界变更工具表；若重载恰好卡在 `ToolStep.capture()` 之后与新实例 `mount()` 之前，该步仍可能写出一次 `tool-removal`。
  - 在尚未提供 `uiConversation.events.register`、`conversation.chat.node` 或 `session.command` 的旧版本宿主中，Chat 提醒自动降级回宿主原生 `ContextInjectionRow`，健康卡自动隐藏一键压缩按钮。

## Testing

- `tests/active-compaction-policy.spec.ts`：覆盖双时钟单 Turn 步龄腐烂、归因白名单、无定价物理下限守卫、前缀缓存 ROI 门控、延后冷却与 `warn → critical` 穿透、`host-prune-only` 按残余压力分级与物理下限保护、以及含工具与无工具提醒文案契约（断言不含 `preserve_notes`）。
- `tests/context-health-subcomponent.spec.ts`：覆盖单向 `tokenUsageCore` 热插拔、旧配置继承与统一开关兼容、根主/子代理/旁路隔离、热会话软禁用与重载立即补挂/漂移自愈、`await next()` 尊重 `reject`/区分 `compaction/end` 与 `compaction/prune`、极简 `compact_context`（`reason` + `retain_recent`）与 `reason` 软截断、非法参数 1 步重试宽限、`defer_compaction` 并发否决与 `turn/end` 纯文本 `turn-ended` 精准结算，以及 `context-advisories.jsonl` 持久化。
- `tests/active-compaction-observability.client.spec.tsx`：覆盖台账读写/聚合（含 `turn-ended` 不计入 `ignored` 与采纳率分母）、请求/趋势锚定、Chat 多语言提醒行（含历史兜底解析）与双工具专属行、单会话趋势轨与实时请求内联条、健康卡空闲一键 `/compact` 及全局协同面板。
- `tests/locale-meta.spec.ts`、`tests/token-usage-card.client.spec.tsx`、`tests/config-forms.client.spec.tsx`：校验 `./context-health` 导出与双语元数据、双命名空间动态表单联动、统一开关保存与子组件关闭态只读折叠提示。
