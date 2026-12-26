# DR: 适配 DSH 0.4.0（以 alpha.2 为准）的破坏性变更、行为漂移与新特性跟进计划

Status: proposed

## Problem

DeepSeek Harness 已进入 `0.4.0` 预发布周期（当前基准 `dsh-v0.4.0-alpha.2`）。对照本插件当前开发基线 `dsh-v0.3.0-rc.4` 与跨代兼容约束（参见 [运行时兼容下限与开发基线](../implemented/2026-12-12-dsh-compat-floor-and-dev-baseline.md)），对 `0.4.0-alpha.2` 的宿主后端、Web 客户端及升级指南进行源码级核查后，发现以下 3 类问题亟需预先固化适配决策与优先级：

1. **直接冲突（阻断安装或破坏布局）**：
   - **`peerDependencies` 上限阻断 `0.4.x`**：[package.json](../../../package.json) 中 4 个 `@deepseek-ai/dsh-*` 声明的上限为 `<0.4.0-0`；尽管 DSH 运行时 `app-boot` 优先按 `engines.dsh: ">=0.2.1-rc.3"` 预检，但 `pnpm`/`npm` 包管理器在 `0.4.0-alpha.2` 下会触发 peer 依赖冲突，且 `devDependencies` 仍停留在 `0.3.0-rc.4` 无法对 `0.4.x` 做类型守卫。
   - **`[data-conversation-composer-overlay]` 彻底移除**：DSH `#11199` 移除了 `ConversationRoot.module.css` 中基于 `[data-conversation-composer-overlay]` 的全幅滚动与宽度拖拽条隐藏规则，改为统一由 View 自行通过负底边距延伸至 sticky composer 下方。本插件 [UsageView.tsx](../../../src/client/UsageView.tsx) 与 [UsageView.module.css](../../../src/client/UsageView.module.css) 仍依赖该标记与 `height: 100%`，在 `0.4.0-alpha.2` 下会导致内联视图止步于输入框上方、底部产生双重留白、左右宽度拖拽条拦截点击；同时 [ToolAttributionPanel.tsx](../../../src/client/ToolAttributionPanel.tsx) 依赖 `closest('[data-conversation-composer-overlay]')` 计算底部遮挡高度，移除标记后弹窗翻转判断将失效。
   - **Cordis 关联服务键名迁移为 `:`**：`0.4.0-alpha.1` 将 `remote.<ns>`、`connection.authentication`、`uiSession.<name>` 统一改为冒号分隔（`remote:pluginManager`）。目前 vendored Cordis 补丁 P19 仍提供静默 `.` → `:` 过渡兼容，但将在后续破坏性发布中移除，影响 [src/client/index.ts](../../../src/client/index.ts) 的 `ctx.inject(['remote.pluginManager'])`（关联 [插件内两步自更新](../implemented/2026-12-22-in-plugin-two-step-self-update-badge.md)）。

2. **静默行为漂移（不报错但统计/诊断失准）**：
   - **自动压缩触发线与尾部保留语义重写**：`dsh-compaction-basic` 默认值由 `thresholdRatio = 0.8`、`headroomTokens = 65,536`、`retainTail = true` 改为 `0.9`、`32,768`、`retainTail = false`（新增 `minSummaryTokens`、`quoteRatio = 0.16`、`quoteTokens = 32,768`），且 `resolveCompactSpec` **不再扣除请求输出上限 `reservedCompletionTokens`**（以默认 DeepSeek 1M 窗口为例，触发线由 `727,040` 延后至 `943,718`，差值超过 216K tokens）。本插件 [src/context-health.ts](../../../src/context-health.ts)、[src/context-health-service.ts](../../../src/context-health-service.ts) 与 [src/context-health/coordinator.ts](../../../src/context-health/coordinator.ts) 仍镜像旧公式与固定 16% 尾部保留（关联 [预设隔离压缩策略解析](../implemented/2026-12-01-preset-scoped-compaction-policy-resolution.md)、[上下文健康与主动压缩子组件](../implemented/2026-12-07-context-health-subcomponent-and-active-compaction.md)），在 `0.4.0` 上会导致水位压力、盈亏平衡轮数 $N_{\text{be}}$、主动压缩门控与 `compact_context` 选区显著失准。
   - **翻译辅助请求被误归入 `other`**：`0.4.0-alpha.1` 将 `translator` 迁入 `dsh-auxiliary-model` 并显式发送 `purpose: 'translation'`。[src/aux-request.ts](../../../src/aux-request.ts) 的 `classifyAuxRequest` 尚未识别 `'translation'`，导致命中 `if (purpose !== undefined) return 'other'` 分支、跳过系统提示词前缀回退，所有 LLM 翻译请求均被误记为 `other` 并触发告警（关联 [记录并单独展示辅助模型请求](../implemented/2026-10-21-auxiliary-model-requests.md)）。
   - **同 Step 内 `max-tokens` 截断压缩重发漏记计费**：`0.4.0` 新增请求输出上限自动收紧；截断后 `compaction-basic` 经 `agent/request-finish` 触发同 `(turn, step)` 内压缩重发，记录带 `finish` chunk 的 `assistant/attempt` 后直接重发，**不发射 `llm/retry`**（宿主 `token-meter` 已升级至 `stateVersion: 3` 计入此类 attempt）。本插件 [src/sync.ts](../../../src/sync.ts)、[src/index.ts](../../../src/index.ts) 与 [src/request-observe.ts](../../../src/request-observe.ts) 仅在 `llm/retry` 或错误 `turn/end` 时消费 `pendingAttemptUsage`，导致前一次已计费的截断尝试被静默覆盖丢弃。
   - **次要漂移与构建同步**：`fork` 子代理现继承父会话当前未结束 turn 中已完成的全部 step（需补中段 fork 回归验证，关联 [fork 继承前缀去重](../implemented/2026-11-22-fork-session-inherited-prefix-dedup.md)）；[tsdown.config.ts](../../../tsdown.config.ts) 中的 `PLATFORM_MODULES` 与宿主 `packages/client/web/src/platform.ts` 存在陈旧偏差（残留已移除的 `ui-attachment`/`schema-form`，缺少 `dsh-client-store`、`zod`、`@tanstack/react-virtual`、`ui-dockkit`）；`ui-sidebar-right` 新增 `openMode: 'background-eager'` 需关注右栏挂载不误切主列。

3. **可跟进的新宿主扩展点**：`0.4.0-alpha.2` 引入了 `ctx.settingsNavigation.open({ section })`、会话永久删除事件 `workspace/session-deleted`、`LlmFailure` / `finish` chunk 的 `traceId` 与 `requestId`、`ui-plugin-manager` 新槽位与 `ctx.pluginChanges`、以及 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })` 等，需要明确哪些纳入跟进清单、哪些暂不引入。

## Proposal

由于 `0.4.0` 仍处于预发布阶段，本提案将 `0.4.0` 适配与后续兼容生命周期拆分为三个清晰阶段：先以**全向后兼容（`0.2.1-rc.3` ～ `0.4.x`）**落地阶段一适配，使其完成即可支持随时发布稳定版；待 DeepSeek Harness 发布 **`0.4.0` 正式版** 后执行阶段三，正式放弃对 `0.2.x` 运行时的支持并清理历史兼容负担。

### 阶段一：必选兼容与失准修复（面向 `0.4.0-alpha.2+`，完成后即可支持发版）

1. **依赖区间与双/三代开发基线**：
   - 将 [package.json](../../../package.json) 中 4 个 `@deepseek-ai/dsh-*` 的 `peerDependencies` 上限扩展至 `<0.5.0-0`（在现有区间后追加 `|| >=0.4.0-0 <0.5.0-0`），保持 `engines.dsh: ">=0.2.1-rc.3"` 不变（除非实施阶段评估跨三代维护成本过高，届时再另立决策抬高下限）。
   - 在 `0.4.0` 进入 `rc` / 稳定版后将 `devDependencies` 基线同步至 `0.4.0`，并保留 CI 矩阵同时守住下限与新基线。
   - 同步刷新 [tsdown.config.ts](../../../tsdown.config.ts) 的 `PLATFORM_MODULES` 列表，使其与宿主 `packages/client/web/src/platform.ts` 对齐（移除过时条目，仅在实际导入新增平台包时评估旧宿主回退风险）。

2. **`UsageView` 布局与 `ToolAttributionPanel` 脱离 `[data-conversation-composer-overlay]`**：
   - [UsageView.tsx](../../../src/client/UsageView.tsx) 增加插件自有容器标记（如 `data-usage-view-host="inline" | "rail"`），[ToolAttributionPanel.tsx](../../../src/client/ToolAttributionPanel.tsx) 的 `resolveComposerClearance` 改查该自有标记而非宿主的 `data-conversation-composer-overlay`。
   - 针对内联视图（`dockMode === 'inline'`）采用**运行期布局模式探测**兼容新旧宿主：在 `useLayoutEffect` 中检测最近的 `[data-conversation-scroll]` 内 `.composerSeat`（或 `[data-composer-card]` 所属席位）是否为 `position: sticky`（0.4 新布局）；
     - 命中 `0.4+` 布局时，移除 `data-conversation-composer-overlay` 依赖并应用官方迁移样式（外层 `.root` 使用 `z-index: 1; display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px)); overflow: hidden;`，移除 `height: 100%`，由内层滚动容器承载 `flex: 1 1 0; min-height: 0; overflow-y: auto` 与底部 `--dsh-composer-height` 留白）；
     - 命中 `0.2 / 0.3` 旧布局时保持原 `data-conversation-composer-overlay` 与 `height: 100%` 行为不变；
     - 右栏 `dockMode === 'rail'` 严格隔离，绝不应用负 `margin-block-end` 与 `1px` 顶边距。

3. **压缩触发线公式与 `retainTail: false` 语义按宿主代次自适应**：
   - 在 [src/context-health-service.ts](../../../src/context-health-service.ts) 解析 `compaction.config` 时，以 `0.4+` 必有字段（`typeof config.minSummaryTokens === 'number' || typeof config.retainTail === 'boolean'`）作为新引擎特征探针：
     - **0.4+ 引擎**：默认 `thresholdRatio = 0.9`、`headroomTokens = 32_768`、`retainTail = false`、`quoteRatio = 0.16`、`quoteTokens = 32_768`，调用 [src/context-health.ts](../../../src/context-health.ts) 计算触发线时**不扣除 `outputReserveTokens`**（`floor(min(W * thresholdRatio, W - headroomTokens))`），并在 `retainTail === false` 时按摘要 + `min(quoteTokens, W * quoteRatio)` 摘录估算压缩后体积；
     - **0.2 / 0.3 引擎**：保留既有默认值（`0.8` / `65_536` / `retainTail = true`）与扣除 `outputReserveTokens` 的触发线公式。
   - 在 [src/context-health/coordinator.ts](../../../src/context-health/coordinator.ts) 中同步读取 `retainTail`：当宿主配置 `retainTail === false` 时，`compact_context` 的 `normal` 模式不再硬按 16% 扣留尾部节点，而是对齐宿主 `selectCompactableRange(..., retainTokens = 0, keepUnread = true)` 仅保留未读尾部工具结果，消除插件主动压缩比宿主更保守的偏差。
   - 核查 UI 触发公式悬停提示文案，按实际生效模式准确展示是否扣除输出上限。

4. **修复 `purpose: 'translation'` 辅助请求分类**：
   - 在 [src/aux-request.ts](../../../src/aux-request.ts) 的 `classifyAuxRequest` 中补齐 `if (purpose === 'translation') return 'translation'`，保留旧版 `TRANSLATION_PROMPT_PREFIX` 前缀回退以兼容 `0.2 / 0.3` 宿主。

5. **补齐同 Step 内 `max-tokens` 截断重发 `assistant/attempt` 计费（对齐 `token-meter` v3）**：
   - 在 [src/sync.ts](../../../src/sync.ts) 与 [src/index.ts](../../../src/index.ts) 的流式/历史事件遍历中，检查每条 `assistant/attempt` 的 `stream` 是否包含终结 `finish` chunk：
     - 若包含 `finish` chunk 且携带有效 `usage`，即使后续同 `(turn, step)` 未发射 `llm/retry` 而直接重发下一次 `assistant/attempt` 或 `assistant/message`，也不覆盖前一次计费，而是为该终结 attempt 生成独立、幂等且可去重的账本记录（标明对应的截断/重试属性，保证与宿主 `token-meter` 汇总口径一致）；
   - 同步调整 [src/request-observe.ts](../../../src/request-observe.ts)，避免同 step 重发覆盖前一次已结束尝试的请求池展示。

6. **Cordis 关联服务键名与边界防御**：
   - 在 [src/client/index.ts](../../../src/client/index.ts) 中为 `remote.pluginManager` 引入双键兼容探测（优先通过 `remote:pluginManager` 注入并在未命中旧宿主时回退 `remote.pluginManager`，或仅在抬高下限后直接切换为 `remote:pluginManager`），确保补丁 P19 移除后平滑过渡。
   - 为 [src/client/usage-dock.ts](../../../src/client/usage-dock.ts) 核验 `sidebar.right` 的 `background-eager` 后台挂载模式：仅当 tab 实际可见（`visible !== false`）时才触发 `onRailMounted` 将主列切回 `chat`（关联 [会话用量视图右栏停靠](../implemented/2026-12-09-session-usage-rightbar-docking.md)）。
   - 为 [src/sync.ts](../../../src/sync.ts) 与 [src/index.ts](../../../src/index.ts) 补齐“mid-turn fork 继承未闭合 `turn/start`”的单元测试，确保 `isOwnSessionEvent`、`openTurns` 与 `RequestObserver` 在新 fork 语义下零回归。
   - 在真实 `0.4.0` 环境中验证新分栏 `UnifiedPluginDetail` 容器宽度下的 [TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 响应式排版与 `openBudgetSettings` 的 `[data-budget-section]` 滚动定位。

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

- 在 `dsh-v0.4.0-alpha.2`（或后续 `0.4.0-rc` / 正式版）以及现行下限宿主下，执行 `pnpm install`、`pnpm run typecheck`、`pnpm test`、`pnpm run build:all` 均无 peer 冲突、无类型错误、无回归失败。
- 在 `0.4.0` Web 端打开会话「用量」内联视图时：视图铺满至窗口底部位于输入框下方，滚动条归 View 自有，底部留白仅一份 `--dsh-composer-height`，左右宽度拖拽条不遮挡点击，底部工具归因气泡能正确感知输入框遮挡并向上翻转；停靠至右栏后无负边距错位。
- 在 `0.4.0` 宿主默认 DeepSeek 1M 路由下，上下文健康诊断展示的自动压缩触发线精确等于 `943,718`（而非旧值 `727,040`），且 `retainTail: false` 下 `compact_context` 选区与宿主的 `selectCompactableRange` 保持一致；旧宿主下保持旧公式回归通过。
- 在 `0.4.0` 宿主中触发 LLM 翻译请求后，用量账本与图表准确归类为 `translation`（而非 `other`），且日志无 `unrecognized bypass model request` 警告。
- 构造同 `(turn, step)` 内包含带 `finish` chunk 的 `assistant/attempt` 后接 `assistant/message` 的测试夹具时，实时与历史同步账本均计入两次请求的 token 与费用，汇总结果与宿主 `token-meter` v3 一致。
- 客户端在移除 Cordis 补丁 P19（仅接受 `:` 关联键）的模拟环境中仍能正常连接 `remote:pluginManager` 完成插件自更新探测，并在旧宿主中保持兼容。
- 实施落地时同步将本提案迁移至 `implemented/`（或按子项拆分落地），并更新所影响旧决策记录的事实描述或部分取代声明。

## Risks

- **`0.4.0` alpha 期持续演进风险**：`alpha.2` 之后至正式版前，宿主仍可能调整 `compaction-basic`、`ui-sidebar-right` 或 `ui-conversation` 细节，正式实施前需基于目标 tag 再次复核升级指南与核心包 diff。
- **跨三代（`0.2.x` / `0.3.x` / `0.4.x`）维护复杂度上升**：压缩触发线双公式、布局特征探测、`remote:pluginManager` 双键回退均会增加条件分支与测试矩阵成本；若 `0.4.0` 正式版出现更多不兼容变动，应果断抬高 `engines.dsh` 下限而非无限堆叠兼容垫片。
- **纯冷扫描无活体 `compaction` 配置时的代次歧义**：在历史离线扫描或无 `compaction-basic` 配置行的极简组合中，特征探针无法读到 `minSummaryTokens`/`retainTail`，只能退回静态默认值；届时需在实施阶段明确默认口径（例如在 0.4 成为主流后将静态默认值切至 `0.9` / `32,768`）。
- **未立即适配的过渡期影响**：在阶段一落地前，提前尝鲜 `dsh-v0.4.0-alpha.2` 的用户会遇到内联「用量」视图底部留白/宽度条叠层、上下文健康触发线偏保守、翻译请求落入 `other` 以及 `max-tokens` 截断重发偶发少计等问题，本提案明确接受这一窗口期，待正式排期集中修复。
