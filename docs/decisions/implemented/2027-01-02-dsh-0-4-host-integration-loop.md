# DR: DSH 0.4 宿主闭环（输入框预算锁定、请求/子代理直跳、事件精准失效与排障透出）

Status: implemented

## Problem

在完成 DSH `0.4.0` 兼容适配与基线升级至 `0.4.0-rc.1` 后（见 [以运行期特征探测完成 DSH 0.4.0-alpha.2 兼容与失准修复](./2026-12-26-dsh-0-4-compat-adaptation.md)、[废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1](./2026-12-27-drop-dsh-0-2-runtime-and-upgrade-baseline.md)），本插件仍有 5 类与宿主深度联动的能力未形成闭环：

1. **预算硬熔断缺少前置输入框锁定**：此前仅在后端 `llm/stream` 瀑布流中抛 `BUDGET_EXCEEDED` 错误阻断发送，用户必须在键入并提交后才得知被拦截；而在 DSH `0.4+` 中，`ctx.conversation.blocks` 允许插件锁定会话输入同时保留模型/渠道选择器可用，使用户可直接切至免费或排除计费渠道继续对话。
2. **请求池无法直跳 Trajectory 请求体**：单会话请求池已展示每次尝试的耗时、缓存命中与失败码，但尚未消费 `ConvViewOwnerProps.inspectRequest(turn, step)`，排障时仍需手工切去 Trajectory 查找对应请求。
3. **子代理用量表无法直跳子代理对话**：子代理用量表点击名称仅在用量页内切换 `focusId` 钻取统计，尚未接入 `ctx.sessions.subagentAddress(id)` 与 `ctx.uiWorkspace.openSession(SubagentAddress)` 提供直达子代理会话的入口。
4. **凭据/渠道改名/设置变更存在缓存滞后**：用户更换 API Key、修改渠道显示名或调整 `llm-pi-ai` 端点 URL 后，配额服务受 45s TTL 缓存约束、主插件受 1s 目录节流与请求触发才写入 `providers.json` 的约束，界面无法即时反映变化。
5. **排障诊断字段未透出**：DSH `0.4.0-rc.1` 的 `StreamChunk('finish')` 与 `LlmFailure` 携带 `requestId`、`traceId`、`status`、`providerRetryAfterMs` 及 `FinishReason('max-tokens').maxTokens`，但此前未进入请求池与排障视图，向供应商提交工单时仍需手动翻日志。

同时，经核实 `0.4.0-rc.1` 真实 `.d.ts` 声明，早期提案 [DSH 0.4.0 可选新特性跟进提案](../proposed/2026-12-26-dsh-0-4-adaptation-and-features.md) 中预期的 `ctx.settingsNavigation`、`ctx.pluginChanges`、`workspace/session-deleted` 在 `0.4.0-rc.1` 中并未发布；且本插件须维持 `engines.dsh: ">=0.3.0-rc.4"` 向后兼容，新增能力必须在 `0.3.0-rc.4` 下通过类型检查与运行期静默降级。

## Decision

围绕 `0.4.0-rc.1` 真实宿主契约落地前后端闭环，并在所有仅 `0.4` 新增的属性与可选宿主服务上使用局部 structural type 与运行期特征探测，保持 `>=0.3.0-rc.4` 零回归兼容：

1. **前端 `ctx.conversation.blocks` 预算硬熔断锁定**：
   - 新增 [composer-budget-blocker.ts](../../../src/client/composer-budget-blocker.ts) 并在 [src/client/index.ts](../../../src/client/index.ts) 中通过可选 `ctx.inject(['conversation'], ...)` 探测 `blocks.set`。
   - 独立于主动提醒开关运行，复听 `subscribeStatsPayload`、活跃会话切换、当前会话 `modelDirectories` 模型/渠道变更及预算/排除渠道/定价区 `SyncedConfig` 变更；判定逻辑与后端 [src/budget-guard.ts](../../../src/budget-guard.ts) 保持一致：命中硬熔断时调用 `blocks.set(sessionId, { reason })` 锁定输入框，切到 `excludedCostProviders`（免费/排除计费渠道）、切到未超限渠道、调高/关闭硬熔断、切换会话或插件卸载时即时 `blocks.set(sessionId, undefined)` 解除锁定。
   - 宿主未挂载 `conversation.blocks` 时静默降级无副作用。
2. **前端 `ConvViewOwnerProps.inspectRequest(turn, step)` 直跳 Trajectory**：
   - [src/usage-record.ts](../../../src/usage-record.ts)（采用 `attemptLocation: { turn, step }` 对齐 `attemptTiming` 风格，避免与历史 legacy JSONL 被剥离的顶层 `turn`/`step` 冲突）、[src/request-observe.ts](../../../src/request-observe.ts)、[src/session-request-details.ts](../../../src/session-request-details.ts) 与 [src/wire.ts](../../../src/wire.ts) 在请求记录与 `RequestDetailView` 上透出可选 `(turn, step)` 坐标（历史旧行缺省省略）。
   - [src/client/UsageView.tsx](../../../src/client/UsageView.tsx) 与 [src/client/UsageRailView.tsx](../../../src/client/UsageRailView.tsx) 透传 `inspectRequest`；仅在 `focusId === sessionId`、宿主提供 `inspectRequest`、且请求为带有效 `(turn, step)` 的非 `aux` / 非 `compaction` 行时，[src/client/RequestPool.tsx](../../../src/client/RequestPool.tsx) 在最新请求头部与历史行时间旁展示紧凑图标按钮直跳 Trajectory。
3. **前端 `UiWorkspace.openSession(SubagentAddress)` + `ctx.sessions.subagentAddress(id)` 子代理直跳**：
   - [src/client/index.ts](../../../src/client/index.ts) 运行期探测 `ctx.sessions.subagentAddress` 与 `ctx.uiWorkspace.openSession`，通过 `canOpenSubagent` / `onOpenSubagent` 注入主列与右栏视图。
   - [src/client/UsageView.tsx](../../../src/client/UsageView.tsx) 保留点击子代理名称在用量页内钻取统计的既有行为，仅对本地子代理且能解析出有效 `SubagentAddress` 的行，在名称旁附加紧凑跳转按钮直达该子代理会话；外部子代理或旧宿主无此 API 时静默隐藏。
4. **后端 5 类宿主事件精准缓存失效**：
   - 配额子插件（[src/quota/plugin.ts](../../../src/quota/plugin.ts)、[src/quota/quota-service.ts](../../../src/quota/quota-service.ts)、[src/quota/credentials.ts](../../../src/quota/credentials.ts)、[src/quota/adapters/magpie.ts](../../../src/quota/adapters/magpie.ts)）在缓存条目记录 `provider`、`apiKeyEnv`、`settingsNs` 元数据，新增 `invalidateProvider`、`invalidateByCredentialRef`、`invalidateBySettingsNamespace` 与 `MagpieDetector.clear()`；监听 `llm/adapters-updated`、`llm/models-updated`、`credentials/reference-updated`、`credentials/record-updated` 与 `settings/document-updated`，按受影响范围精准失效，无关渠道缓存保持命中。
   - 主插件（[src/index.ts](../../../src/index.ts)）监听 `llm/adapters-updated`、`llm/models-updated` 与 `llm-*` 的 `settings/document-updated`，立即刷新 `providers.json` 渠道显示名；仅当 URL 推导的 `providerPricingAliases` 实际变化时清理 `BudgetGuard` 与汇总 rollup，避免无关设置保存触发缓存雪崩。
5. **请求池排障字段按需透出与一键复制**：
   - 在 [src/usage-record.ts](../../../src/usage-record.ts)、[src/aux-request.ts](../../../src/aux-request.ts)、[src/request-observe.ts](../../../src/request-observe.ts)、[src/session-request-details.ts](../../../src/session-request-details.ts) 与 [src/wire.ts](../../../src/wire.ts) 中新增独立命名的可选字段 `providerRequestId`、`providerTraceId`、`httpStatus`、`providerRetryAfterMs`、`finishMaxTokens`（并在请求池视图按需携带 `truncated`，避免与内部主键 `UsageRecord.requestId` 冲突），通过局部 structural type 提取以兼容 `0.3.0-rc.4` 类型定义。
   - [src/client/RequestPool.tsx](../../../src/client/RequestPool.tsx) 保持表格列数与默认行高不变：`max-tokens` 截断以紧凑琥珀标记 + `HoverHint` 提示，`httpStatus`/`providerRetryAfterMs` 融入失败说明，携带排障字段的请求提供按需展开的 `ID` 按钮及紧凑排障条，支持一键复制 `Request ID` 与 `Trace ID`。

## Alternatives considered

- **把预算输入框锁定耦合到 `ProactiveAlertsController`** —— 否决。主动提醒允许用户关闭（`alerts.enabled: false`），但预算硬熔断是独立的安全护栏；拆分为独立的 `ComposerBudgetBlocker` 可保证关闭提醒时硬熔断锁定仍准确生效，且职责边界清晰。
- **收到任意 `credentials/*` 或 `settings/document-updated` 事件后一律全量 `clearCache()`** —— 否决。本插件支持 19+ 供应商配额查询，任意无关设置保存或单个渠道换 Key 若触发全量失效，会引发大量冗余上游配额请求；利用缓存条目上的 `apiKeyEnv` / `settingsNs` / `provider` 元数据做精准失效，可在零滞后的同时保护无关渠道缓存。
- **在请求池主表格新增 Request ID / Trace ID 常驻列** —— 否决。请求池表格已有 12～13 列并冻结了最小列宽，常驻展示长 ID 会严重挤压指标列且违背本仓库紧凑克制 UI 规范；改为按需展开紧凑排障条 + 一键复制，正常浏览零干扰、排障时一键可达。
- **把子代理行点击名称本身改为直接跳出 UsageView 打开子代理会话** —— 否决。点击名称在用量页内钻取子代理明细是既有高频交互；在名称旁增加紧凑直跳图标按钮可同时保留统计钻取与会话跳转两种工作流。

## Consequences

- 获得：
  - 预算硬熔断在前端输入阶段即清晰可见，用户可直接通过宿主模型选择器切至免费/排除渠道即时恢复输入。
  - 请求池具备排障 ID 一键复制、截断/退避可视化及直跳 Trajectory 请求体的完整诊断闭环，子代理用量表支持直达对应子代理会话。
  - 换 Key、改渠道名、改端点 URL 后配额与渠道展示名即时刷新，不再受 45s TTL 或下次请求触发滞后影响。
  - 全链路通过 `0.3.0-rc.4` 与 `0.4.0-rc.1` 双版本 `ci:local` 类型与单测矩阵验证。
- 代价：
  - 仅在 `0.4.0-rc.1` 才有的 chunk/failure 字段（`traceId`、`FinishReason.maxTokens` 等）须维持结构化窄化提取逻辑，直到未来将 `engines.dsh` 下限抬升至 `0.4.x`。
  - 历史旧 JSONL 行不含 `turn`/`step` 与排障字段，仅对新记录与实时观察到的请求生效（旧行静默不展示对应按钮，无需迁移重写日志）。

## Related

- 前置兼容：[以运行期特征探测完成 DSH 0.4.0-alpha.2 兼容与失准修复](./2026-12-26-dsh-0-4-compat-adaptation.md)
- 基线演进：[废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1](./2026-12-27-drop-dsh-0-2-runtime-and-upgrade-baseline.md)
- 提案跟进与勘误：[DSH 0.4.0 可选新特性跟进提案](../proposed/2026-12-26-dsh-0-4-adaptation-and-features.md)
