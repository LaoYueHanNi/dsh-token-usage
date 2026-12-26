# DR: DSH 0.4.0 可选新特性跟进与正式版发布后放弃 0.2.x 路线提案

Status: proposed

## Problem

> [!NOTE]
> 本提案原“阶段一：DSH `0.4.0-alpha.2` 必选兼容与失准修复（全部 6 项）”已通过运行期特征探测全向后兼容落地，详见 [DSH 0.4.0-alpha.2 兼容与失准修复](../implemented/2026-12-26-dsh-0-4-compat-adaptation.md)。本提案现仅跟踪后续两个未实施阶段：按需跟进的 `0.4.0` 新扩展点，以及 `0.4.0` 正式版发布后放弃 `0.2.x` 运行时支持的下限退坡清理。

DeepSeek Harness 已进入 `0.4.0` 预发布周期（当前基准 `dsh-v0.4.0-alpha.2`）。在完成全向后兼容适配后，仍需预先明确两项中长期路线决策：

1. **可跟进的新宿主扩展点**：`0.4.0-alpha.2` 引入了 `ctx.settingsNavigation.open({ section })`、会话永久删除事件 `workspace/session-deleted`、`LlmFailure` / `finish` chunk 的 `traceId` 与 `requestId`、`ui-plugin-manager` 新槽位与 `ctx.pluginChanges`、以及 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })` 等，需要明确哪些纳入跟进清单、哪些暂不引入。
2. **跨三代（`0.2.x` / `0.3.x` / `0.4.x`）维护退坡里程碑**：随着 `0.4.0` 适配落地，插件目前已同时维护 `0.2.1-rc.3` / `0.3.x` / `0.4.x` 三代兼容分支与 CI 矩阵（参见 [运行时兼容下限与开发基线](../implemented/2026-12-12-dsh-compat-floor-and-dev-baseline.md)）。需约定何时放弃 `0.2.x` 运行时支持、清理哪些专属垫片，并划清与历史磁盘数据兼容的界线。

## Proposal

### 阶段二：按需跟进的新特性清单（独立立项、不阻塞 0.4.0 兼容）

以下特性不构成兼容性冲突，按用户价值排期分批评估，单项落地时另立或更新对应决策记录：

1. **接入 `ctx.settingsNavigation.open({ section: 'token-usage' })`（优先推荐）**：在侧栏摘要卡片、主面板或插件配置页提供直达「设置 → Token 用量」的轻量入口（可选注入，旧宿主静默隐藏）。
2. **监听 `workspace/session-deleted` 清理失效派生状态（推荐）**：宿主现支持永久删除会话并广播 `{ sessionIds }`；本插件应保持历史账本金额完整（不删除已发生消费的 JSONL 行，延续 `sync.ts` 保护原则），但可监听该事件清理 `sessions.json` 中过期的上下文健康快照、内存缓存与跳转失效状态。
3. **请求池透出 `traceId` / `requestId`（推荐）**：`0.4.0` 在 `StreamChunk('finish')` 与 `LlmFailure` 中透出 `x-ds-trace-id` / `x-ds-request-id`，可在实时请求池（`RequestPool`）详情中按需展示，方便用户排查 DeepSeek / 供应商请求异常。
4. **消费 `ctx.pluginChanges.bundle('@laoyuehanni/dsh-token-usage')`（低优观察）**：在宿主正在升级或重载本插件包时暂停前端轮询/防抖拉取，减少过渡期瞬时 404/503 噪音。
5. **适配 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })`（低优观察）**：右栏被用户折叠后，再次点击主列「停靠到右栏」时自动揭示并聚焦该 tab，替代手工展开。
6. **暂不跟进项**：`dsh-auxiliary-model` 槽位绑定（本插件自身不发起辅助 LLM 调用）、`sessionSearch` 流式检索（用量页已有本地维度索引）、`ctx.commandUi`（暂无斜杠命令需求）、`plugins.detail.*` 自定义详情壳（既有 `plugins.bundle.config` 已满足且兼容旧宿主）。

### 阶段三：DSH `0.4.0` 正式版发布后放弃 `0.2.x` 运行时支持（下限退坡与清理）

一旦 DeepSeek Harness 正式发布 `0.4.0`（非 alpha/rc），本插件将不再承担 `0.2.x` / `0.3.x` / `0.4.x` 跨三代维护成本，依据 [运行时兼容下限与开发基线](../implemented/2026-12-12-dsh-compat-floor-and-dev-baseline.md) 第 6 条正式抬高最低支持版本（下限升至 `0.3.0`，届时通过新决策记录部分取代该决策的下限条款），并系统性清理 `0.2.x` 专属兼容代码：

1. **依赖清单与 CI 矩阵**：
   - `package.json` 的 `engines.dsh` 由 `>=0.2.1-rc.3` 抬高至 `>=0.3.0`（或当时最稳妥的 `0.3.x` 下限），`peerDependencies` 移除 `0.2.1-rc.3` / `0.2.2` / `0.2.3` 三段区间，收敛为 `>=0.3.0-0 <0.5.0-0`；同步更新中英文 README 徽章与最低版本要求。
   - `.github/workflows/ci.yml` 的双版本矩阵下限由 `0.2.1-rc.3` 抬高至 `0.3.x`，基线对齐 `0.4.0`，消除 React 18 / Cordis 4.0 旧矩阵负担。
2. **清理客户端 `0.2.x` 专属垫片**：
   - [src/client/index.ts](../../../src/client/index.ts)：移除 `0.2.1-rc.3 ~ 0.2.2-rc.5` 缺失 `SyncedConfig` 时的 `configForms` 双源配置回退逻辑；移除 `conversation.view` 为 `0.2.x` `inject` 与字符串 `focus` 保留的宽松 `as unknown` 注册包装；移除 `pluginNavigation` 缺失回退。
   - [src/client/UsageRailView.tsx](../../../src/client/UsageRailView.tsx)：移除旧版 `sessions.list` 的 `legacyCurrent` 字段回退。
   - [tsdown.config.ts](../../../tsdown.config.ts)：彻底移除 `0.2.x` 遗留的 `ui-attachment` / `schema-form`，严格对齐 `0.3+ / 0.4` 的 `PLATFORM_MODULES`。
3. **清理后端 `0.2.x` 专属垫片**：
   - [src/budget-guard.ts](../../../src/budget-guard.ts)：删除 `0.2.1-rc.3` 的 `new LlmError(text, BUDGET_EXCEEDED_CODE as never)` 构造路径与 `as never` 断言，统一使用 `LlmError.fromFailure`。
   - [src/route-admission.ts](../../../src/route-admission.ts)：删除 `0.2.2` 无宿主默认路由鉴权时的手动 `connection.admit` 二次鉴权路径，直接消费 `0.2.3+ / 0.3+` 宿主 `webServer` 传入的第 3 参数已认证 `peer`。
   - [src/index.ts](../../../src/index.ts)：移除 `0.2.1` 无 `ctx.agents.turnBoundaryOf` 时调用已废弃 `session.snapshotEvents()` 的回退分支。
4. **明确保留历史数据向后兼容（不随 `0.2.x` 运行时一并删除）**：
   - 放弃 `0.2.x` 仅针对**宿主运行时 API 兼容层**；用户既有磁盘账本与历史会话日志的只读兼容逻辑（如 `providers.json` 旧名归一化、`web-call.ts` 早期 `{ query }` 解析、`usage-log` / `sessions.json` 历史行读取及 `repairLegacyImageCompressedSessionLogs`）属于持久数据兼容，继续保留。

## Alternatives considered

- **在 `0.4.0` 正式版发布前就提前放弃 `0.2.x`（或正式版发布后继续无限期兼容 `0.2.x`）** —— 均不采纳。前者会在 `0.4.0` 尚在预发布阶段时过早切断现网 `0.2.x` 用户，阻碍阶段一适配后立刻发版；后者则会让插件长期背负 `0.2.x` / `0.3.x` / `0.4.x` 跨三代的分支与测试矩阵成本。以 `DSH 0.4.0` 正式发布作为下限切换里程碑，在发版窗口与维护成本之间取得平衡。
- **放弃 `0.2.x` 运行时支持时顺带删除早期会话/账本字段的只读兼容** —— 否决。升级到 `0.3+ / 0.4` 的老用户仍持有在 `0.2.x` 时期落盘的 JSONL 账本、会话日志与 `providers.json`，历史数据解码必须继续保留。
- **在 `alpha.2` 当下立刻硬切 `devDependencies` 至 `alpha` 且不保留旧宿主兼容** —— 否决。阶段一以特征探测实现向后兼容后即可直接支持在 `0.5.x` 发版同时覆盖 `0.2.1-rc.3 ~ 0.4.0-alpha.2`；是否同步将 `devDependencies` 升至 `0.4.0-alpha.2` 仅影响开发期与 CI 类型校验，不影响发版对用户的运行时兼容性。
- **让 `UsageView` 直接移除 `data-conversation-composer-overlay` 并硬切 0.4 CSS，放弃旧宿主样式探测** —— 否决。在 `0.2 / 0.3` 宿主中 `.composerSeat` 为 `position: absolute`，若同时施加 `margin-block-end: calc(-1 * var(--dsh-composer-height))` 会导致视图底部越界并隐藏宽度拖拽条失效，在仍宣称支持 `>=0.2.1-rc.3` 期间不可接受。
- **仅通过 `package.json` 版本号判断宿主是 0.3 还是 0.4 来切换压缩公式与布局** —— 否决。运行期读取宿主版本号在浏览器端不可靠且与包解耦原则相悖；改用**特征探测**（后端探测 `compaction.config` 的 `minSummaryTokens`/`retainTail`，前端探测 composer seat 的 `position: sticky`）对自定义组合和中间预发布版更健壮。

## Acceptance criteria

- **阶段二（可选新特性）**：每一项跟进特性均通过可选特征探测接入，旧宿主下静默降级且不破坏既有测试，并各自附带独立单测与决策记录。
- **阶段三（放弃 `0.2.x` 运行时支持）**：仅在 DeepSeek Harness `0.4.0` 正式版发布后执行；执行后 `engines.dsh` 与 `peerDependencies` 下限抬高至 `0.3.x`、CI 矩阵收敛为 `0.3.x` + `0.4.0`、上述 `0.2.x` 专属运行时垫片全部清理、历史磁盘数据只读兼容测试全部保留通过，并新建 `implemented` 决策记录部分取代 [运行时兼容下限与开发基线](../implemented/2026-12-12-dsh-compat-floor-and-dev-baseline.md) 的下限条款。

## Risks

- **`0.4.0` alpha 期持续演进风险**：`alpha.2` 之后至正式版前，宿主仍可能调整新扩展点签名（如 `settingsNavigation`、`workspace/session-deleted`、`pluginChanges`），阶段二特性须在目标接口稳定后再接入。
- **阶段三误删历史数据只读兼容的风险**：清理 `0.2.x` 运行时垫片时，必须逐项对照保留清单，防止误删 `providers.json` 旧名归一化、`web-call.ts` 旧入参解析、`sessions.json` / JSONL 历史行读取与 `repairLegacyImageCompressedSessionLogs`。
