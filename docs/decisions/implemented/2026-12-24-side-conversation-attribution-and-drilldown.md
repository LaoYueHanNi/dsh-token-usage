# DR: 侧边对话归属主会话与下钻分析展示

Status: implemented

## Problem

DeepSeek Harness 实验插件 `@deepseek-ai/dsh-client-ui-sidechat` 通过从主对话最新已存储事件处 fork 创建独立 Session 实现侧边对话，并在会话头写入 `origin: 'side'`、`parentSession` 与 `inheritedEventCount`。在原有实现中：

1. **费用被拆成独立顶层行**：`SessionMeta` 与同步/实时采集逻辑仅保留 `origin === 'subagent'`，丢弃了 `origin === 'side'`；`buildLineageIndex` 与 `buildSessionRows` 也只折叠 `origin === 'subagent'`，导致侧边对话与所属主会话在全局会话表中分裂为两行，主会话总费用失真。
2. **侧边对话缺乏用量分析入口**：`client-ui-sidechat` 在右侧栏渲染的 Tab 不含 Session 头部和视图切换栏，而主对话的用量页签只展示 `origin === 'subagent'` 子会话，用户既无法在主对话下看到侧边对话开销，也无法下钻分析单条侧边对话的趋势图、模型分布、缓存命中率与请求明细。
3. **上下文健康度口径不一致**：实时结算路径（`isRootMainSession`）已排除 `origin === 'side'`，但历史全量同步（`src/sync.ts`）仍用 `origin !== 'subagent'` 判断，导致全量扫描与实时结算口径分叉。

## Decision

在复用 [服务端统一子树范围解析](2026-11-06-server-side-subtree-scope.md) 与 [分支继承前缀去重](2026-11-22-fork-session-inherited-prefix-dedup.md) 既有骨架的前提下，将侧边对话纳入主会话派生子树并与子智能体语义分离：

1. **元数据保留 `origin: 'side'` 且不侵入普通分支**：
   - `SessionMeta.origin`（`src/session-meta.ts`）扩展为 `'subagent' | 'side'`，`src/index.ts` 与 `src/sync.ts` 同步透传 `'side'`；普通「分支到新对话」仍无 `origin`，继续作为独立顶层会话。
   - `src/sync.ts` 的上下文健康度扫描条件收紧为 `origin === undefined`，与 `src/index.ts` 及 `src/context-health/coordinator.ts` 的 `isRootMainSession` 保持一致。
2. **血缘聚合复用 `subtree`，计数与名单与子智能体分列**：
   - `buildLineageIndex`（`src/stats.ts`）同时接纳 `origin === 'subagent'` 与 `origin === 'side'`，使 `resolveSessionScope(..., 'subtree')`、`buildSessionRows` 与年度报告自动将侧边对话汇总进主会话。
   - `SessionUsageRow`（`src/wire.ts`）保持 `childCount` 专指子智能体，新增可选 `sideCount`、`sideCost`（供全局列表角标与主/侧边费用拆分提示）以及 `origin?: 'side'`（仅在跨时间窗或主会话缺失、侧边对话作为孤儿顶层行兜底展示时附带）。
   - `SessionDetailStatsPayload` 新增服务端权威的 `sideConversations`（`buildSideConversationRoster`）与 `parentSession`（`resolveParentSessionRef`），每条侧边对话作为独立 `ChildGroup` 复用现有 `children` 明细统计。
3. **前端在主会话用量视图提供一等下钻入口**：
   - `UsageRows.tsx` 在主会话行并列展示 `含 N 个侧边` 角标（Hover 呈现主对话与侧边对话费用拆分）及孤儿行 `侧边` 标识。
   - `UsageView.tsx` 在「子会话」表之后新增「侧边对话（N）」明细表（以服务端 `sideConversations` 为权威来源并过滤零消费空白侧栏 Tab），支持点击任意侧边对话切换 `focusId` 下钻查看完整分析视图，并借助 `parentSession` 回退保证已归档侧边对话同样可返回主对话；范围切换按钮文案按派生会话存在情况动态显示。
   - `RequestPool.tsx` 将来源列扩展为 `本会话` / `子会话` / `侧边对话`；`CostPill.tsx` 通过 `subtreeIdsWithSide` 纳入侧边对话刷新，并在浮窗中按实际构成动态展示 `含侧边` / `含子会话` / `含子会话与侧边` 角标及独立的主会话 / 子会话 / 侧边对话费用拆分行。

## Alternatives considered

- **把侧边对话直接混入现有「子会话（Subagents）」表格与 `childCount`** —— 侧边对话是用户主动开启的旁路问答，并非 Agent 委派的子智能体，混用会导致子智能体数量、团队模式（`teamMode`）徽章和语义名列失真；独立 `sideCount` 与「侧边对话」分区既复用底层 `ChildGroup` 管道又保持概念清晰。
- **仅靠前端 `session.list` 镜像构造侧边对话列表与返回父会话指针** —— 侧边对话关闭或显式归档后可能不再出现在客户端实时镜像中，导致历史高额侧边对话无法在主会话用量页签下钻或下钻后失去返回按钮；由服务端 `sessions.json` 返回 `sideConversations` 与 `parentSession` 可在归档后依旧稳定可用。
- **升级时修改 `state.json` 强制启动自动全量同步回填 `origin: 'side'`** —— 会打破现有「已有 `metaSyncedAt` 时启动不强扫全库」的契约与既有单测断言；新产生的侧边对话实时即落盘 `origin: 'side'`，升级前已有历史数据由用户按需触发一次手动全量同步补齐，代价更可控。

## Consequences

- 所得：侧边对话费用准确归入所属主会话，消除全局会话表分裂与主会话费用低估；用户无需依赖侧栏 Header 即可在主会话用量页签一键下钻分析任意（含已归档）侧边对话的完整用量与请求池明细，同时保持与 [子智能体语义名与团队徽章](2026-11-23-subagent-semantic-names-and-team-badge.md) 及普通分支独立计费规则的完全兼容。
- 代价：升级前已落盘到 `sessions.json` 的历史侧边对话在执行一次手动「全量同步」前仍无 `origin: 'side'` 标记，需全量同步后才会合并进对应主会话行；`SessionDetailStatsPayload` 在存在侧边对话或下钻派生会话时增加少量轻量身份字段。
