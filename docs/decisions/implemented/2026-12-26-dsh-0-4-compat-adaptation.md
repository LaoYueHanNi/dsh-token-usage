# DR: 以运行期特征探测完成 DSH 0.4.0-alpha.2 兼容与失准修复（保持 0.2.1-rc.3 ～ 0.4.x 全向后兼容）

Status: implemented

## Problem

DeepSeek Harness `0.4.0` 预发布线（以 `dsh-v0.4.0-alpha.2` 为准）引入了 6 项直接影响本插件安装、Web 布局或统计准确性的变更（完整调研与后续路线见 [DSH 0.4.0 新特性跟进与放弃 0.2.x 路线提案](../proposed/2026-12-26-dsh-0-4-adaptation-and-features.md)）：

1. **`peerDependencies` 上限阻断 `0.4.x`**：[package.json](../../../package.json) 中 4 个 `@deepseek-ai/dsh-*` 的声明上限为 `<0.4.0-0`，且 [tsdown.config.ts](../../../tsdown.config.ts) 的 `PLATFORM_MODULES` 残留已在 `0.4` 移除的 `@deepseek-ai/dsh-client-ui-attachment` 与 `@deepseek-ai/dsh-client-schema-form`。
2. **`[data-conversation-composer-overlay]` 彻底移除**：DSH `#11199` 移除了 `ConversationRoot.module.css` 中依赖该属性的全幅滚动与宽度拖拽条隐藏规则，改为由 View 通过负底边距与内层滚动区自行延伸至 `position: sticky` 输入框下方；原依赖该属性的 [UsageView.tsx](../../../src/client/UsageView.tsx) 与 [ToolAttributionPanel.tsx](../../../src/client/ToolAttributionPanel.tsx) 在 `0.4.0` 下会出现底部双重留白、宽度拖拽条拦截点击以及底部气泡翻转失效。
3. **自动压缩触发公式与 `retainTail: false` 重写**：`dsh-compaction-basic` 默认参数改为 `thresholdRatio = 0.9`、`headroomTokens = 32,768`、`retainTail = false`（新增 `minSummaryTokens`、`quoteRatio = 0.16`、`quoteTokens = 32,768`），且 `resolveCompactSpec` 不再扣除输出预留 `reservedCompletionTokens`（默认 DeepSeek 1M 窗口触发线由 `727,040` / `838,860` 变为 `943,718`）。若不跟进，上下文健康压力、$N_{\text{be}}$ 与 `compact_context` 选区均会显著失准。
4. **翻译辅助请求携带 `purpose: 'translation'` 误落入 `other`**：`translator` 迁入 `dsh-auxiliary-model` 后显式发送 `purpose: 'translation'`，[src/aux-request.ts](../../../src/aux-request.ts) 未识别该 purpose 而跳过旧前缀回退，导致全部翻译请求误记为 `other`。
5. **同 Step 内 `max-tokens` 截断压缩重发漏记计费**：`0.4.0` 新增输出上限收紧截断后的同 `(turn, step)` 压缩重发，仅落盘带终结 `finish` chunk 的 `assistant/attempt` 而不发 `llm/retry`（宿主 `token-meter` 已升级至 `stateVersion: 3` 计入）。本插件若只把 `assistant/attempt` 当作失败待消费槽位，会覆盖丢弃该次已计费调用。
6. **Cordis 关联服务键名迁至 `:` 与右栏 `background-eager` 预挂载**：`remote.pluginManager` 规范化为 `remote:pluginManager`（P19 过渡补丁后续将移除）；`ui-sidebar-right` 新增 `openMode: 'background-eager'` 会在 tab 不可见时预挂载 body，可能导致右栏误将主列切回 `chat`。

同时，本插件需在 `0.4.0` 正式版发布前保持 `engines.dsh: ">=0.2.1-rc.3"` 向后兼容（参见 [运行时兼容下限与开发基线](./2026-12-12-dsh-compat-floor-and-dev-baseline.md)），确保适配完成后即可随时发布 `0.5.x` 覆盖 `0.2.x` / `0.3.x` / `0.4.x` 全部用户。

## Decision

采用**运行期特征探测**而非硬切版本号或放弃旧宿主，一次性落地全部 6 项 `0.4.0-alpha.2` 兼容适配：

1. **依赖区间、平台外部表与 CI 三代矩阵**：
   - [package.json](../../../package.json) 的 4 个 `@deepseek-ai/dsh-*` `peerDependencies` 统一追加 `|| >=0.4.0-0 <0.5.0-0`，保持 `engines.dsh: ">=0.2.1-rc.3"` 与锁文件开发基线 `0.3.0-rc.4` 不变。
   - [.github/workflows/ci.yml](../../../.github/workflows/ci.yml) 将宿主兼容矩阵扩展为三代：`0.2.1-rc.3`（下限）、`0.3.0-rc.4`（锁文件基线）、`0.4.0-alpha.2`（0.4 预发布线）。
   - [tsdown.config.ts](../../../tsdown.config.ts) 从 `PLATFORM_MODULES` 中移除已删除且本插件未使用的 `@deepseek-ai/dsh-client-ui-attachment` 与 `@deepseek-ai/dsh-client-schema-form`。
2. **`UsageView` 双代布局探测与 `ToolAttributionPanel` 自有容器标记**：
   - [UsageView.tsx](../../../src/client/UsageView.tsx) 为外层 `.root` 添加插件自有标记 `data-usage-view-host="inline" | "rail"`，并在 `effectiveDockMode === 'inline'` 时通过 `useLayoutEffect` 检测最近的 `[data-conversation-scroll]` 兄弟节点是否存在 `position: sticky` 的 composer seat：
     - 命中 `0.4+` 布局时，移除废弃的 `data-conversation-composer-overlay` 属性、挂上 `data-composer-layout="sticky"`，由 [UsageView.module.css](../../../src/client/UsageView.module.css) 应用官方迁移规则（`z-index: 1`、`flex: 1 1 0`、`min-height: 0`、`margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))`、`overflow: hidden`）并将滚动委托给内层 `.scrollBody`；
     - 未命中（`0.2 / 0.3` 旧宿主）保持原有 `data-conversation-composer-overlay` 与 `height: 100%` 行为；
     - `dockMode="rail"` 严格隔离，绝不应用负底边距与 `1px` 顶边距。
   - [ToolAttributionPanel.tsx](../../../src/client/ToolAttributionPanel.tsx) 的 `resolveComposerClearance` 改为查询 `[data-usage-view-host], [data-conversation-composer-overlay]` 并在 `rail` 下返回 `0`，脱离对废弃宿主属性的依赖。
3. **自动压缩触发公式与 `retainTail: false` 双代自适应**：
   - [src/context-health.ts](../../../src/context-health.ts) 导出 `DSH_0_4_COMPACTION_*` 默认常量与特征探针 `isV04CompactionConfig`（检查 `minSummaryTokens`、`retainTail`、`quoteTokens`、`quoteRatio` 及 `modelPolicies` 同名键）；`explainCompactionTriggerTokens` / `computeCompactionTriggerTokens` 新增 `deductOutputReserve?: boolean`（缺省 `true` 保持旧口径，`false` 时不扣 `outputReserveTokens`）。
   - [src/context-health-service.ts](../../../src/context-health-service.ts) 与 [src/wire.ts](../../../src/wire.ts) 在探测到 `0.4+` 压缩配置时自动切换为 `0.9` / `32,768` / `compactionDeductsOutputReserve: false`，并在 `retainTail === false` 时：以 `min(quoteTokens, floor(W * quoteRatio))` 估算 $N_{\text{be}}$ 的压缩后体积，同时向主动压缩门控传入 `compactionRetainTokens = 0`。
   - [src/context-health/coordinator.ts](../../../src/context-health/coordinator.ts) 的 `resolveRetainBudgetTokens` 在 `0.4+` 且有效 `retainTail === false` 时返回 `0`，使 `compact_context(normal)` 与宿主的 `selectCompactableRange(..., retainTokens = 0, keepUnread = true)` 对齐。
   - [src/client/ContextHealthCard.tsx](../../../src/client/ContextHealthCard.tsx) 在 `compactionDeductsOutputReserve === false` 时于触发公式浮层展示 `W − H`（省略不参与计算的 `O` 参数行）且不在进度条扣除输出预留块。
4. **翻译辅助请求 `purpose: 'translation'` 分类**：
   - [src/aux-request.ts](../../../src/aux-request.ts) 的 `classifyAuxRequest` 在未知 purpose 兜底之前显式识别 `purpose === 'translation'`，同时保留旧版 `TRANSLATION_PROMPT_PREFIX` 前缀回退。
5. **同 Step 内终结非错误 `assistant/attempt` 独立计费（对齐 `token-meter` v3）**：
   - [src/usage-record.ts](../../../src/usage-record.ts) 新增 `extractFinishFromStream`、`isBilledFinishedAttempt` 与 `recordFromFinishedAttempt`，并在 `recordOfEvent` 中接入 `assistant/attempt`：当且仅当流包含非 `error`、非 `aborted` 的终结 `finish` chunk 且携带有效 `usage` 时，产出幂等账本行 `attempt:<sessionId>:<seq>`（不干扰原有错误/重试尝试通过 `pendingAttemptUsage` 归入 `failure:<session>:<seq>` 的逻辑）。
   - [src/sync.ts](../../../src/sync.ts) 与 [src/index.ts](../../../src/index.ts) 共享该逻辑并推进同 step 的起始时间锚点；[src/request-observe.ts](../../../src/request-observe.ts) 将此类 `assistant/attempt` 独立绑定至 `attempt:<session>:<seq>`，同时收紧 `lastAttemptOf` 只匹配 `kind === 'request'` 以防同 step 内压缩调用干扰链接。
6. **`remote:pluginManager` 双键兼容与 `UsageRailView` 后台预挂载防御**：
   - [src/client/index.ts](../../../src/client/index.ts) 同时注册 `remote:pluginManager`（0.4+ 规范键）与 `remote.pluginManager`（0.2/0.3 旧键）注入并去重优先前者，[src/client/update-client.ts](../../../src/client/update-client.ts) 的 `readPluginManager` 同步支持双键直读，移除 P19 补丁后仍可平滑工作。
   - [src/client/UsageRailView.tsx](../../../src/client/UsageRailView.tsx) 检查 `tabInfo.tab.visible !== false && tabInfo.sidebar?.expanded !== false`，避免 `background-eager` 后台预挂载误调 `onRailMounted` 切走主列。

## Alternatives considered

- **通过读取宿主版本号切换压缩公式与前端布局** —— 否决。浏览器侧无法可靠获知宿主的精确 semver，且版本号分支对自定义组合或中间预发布版本极易错判；以 `compaction.config` 必有字段与 `[data-conversation-scroll]` 兄弟节点的 `position: sticky` 作为运行期特征探针更准确、零耦合。
- **直接移除 `data-conversation-composer-overlay` 并硬切 0.4 CSS** —— 否决。在 `0.2 / 0.3` 旧宿主中 `.composerSeat` 为 `position: absolute`，叠加负 `margin-block-end` 会导致底部越界且失去隐藏宽度拖拽条的能力。
- **把 `max-tokens` 截断重发的 `assistant/attempt` 记为 `kind: 'failure'`** —— 否决。该调用并未发生 `LlmFailure`，而是模型正常完成生成直至输出上限并按真实 token 计费，宿主 `token-meter` v3 将其直接计入总用量；记为普通请求行（`attempt:<session>:<seq>`）可保证账本统计、模型归因与对账口径和宿主一致。
- **在 `0.4.0-alpha.2` 阶段直接把锁文件 `devDependencies` 切到 alpha 并提前放弃 `0.2.x`** —— 否决。`0.4.0` 仍处预发布阶段，锁文件继续锚定 `0.3.0-rc.4` 并用 CI 第三条 leg 持续验证 `0.4.0-alpha.2`，待 `0.4.0` 正式版发布后再按 [DSH 0.4.0 新特性跟进与放弃 0.2.x 路线提案](../proposed/2026-12-26-dsh-0-4-adaptation-and-features.md) 统一切换基线并退坡 `0.2.x`。

## Consequences

- 获得：
  - 插件无需牺牲现网 `0.2.1-rc.3` / `0.3.x` 用户即可直接支持发布兼容 `dsh-v0.4.0-alpha.2+` 的稳定版。
  - 新增后端与客户端专项回归套件 [tests/dsh-0-4-compat.spec.ts](../../../tests/dsh-0-4-compat.spec.ts) 与 [tests/dsh-0-4-ui.client.spec.tsx](../../../tests/dsh-0-4-ui.client.spec.tsx)（含 mid-turn fork `subagent-fork-step` 验证），并接入 CI 三代矩阵守卫。
- 代价：
  - 代码中新增了三组跨代运行期探测分支（压缩公式、`UsageView` 布局、`remote:pluginManager` 双键），其中 `0.2.x` 专属垫片计划在 DSH `0.4.0` 正式版发布后随阶段三一并清理。
  - 纯离线扫描且宿主未加载 `compaction-basic` 配置时，无法从活体配置探针识别 `0.4+`，仍回退至静态默认值（待 `0.4` 成为正式主流后可评估切换静态默认值）。
