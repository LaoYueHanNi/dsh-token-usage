# DR: DSH 0.4.0 可选新特性跟进提案

Status: proposed

## Problem

> [!NOTE]
> 本提案原“阶段一：DSH `0.4.0-alpha.2` 必选兼容与失准修复（全部 6 项）”已通过运行期特征探测全向后兼容落地，详见 [DSH 0.4.0-alpha.2 兼容与失准修复](../implemented/2026-12-26-dsh-0-4-compat-adaptation.md)；原“阶段三：放弃 `0.2.x` 运行时支持”已于 2026-12-27 落地，详见 [废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1](../implemented/2026-12-27-drop-dsh-0-2-runtime-and-upgrade-baseline.md)。本提案现仅跟踪未实施的阶段二：按需跟进的 `0.4.0` 新宿主扩展点。

DeepSeek Harness 已进入 `0.4.0` 候选发布周期（当前基准 `0.4.0-rc.1`）。在完成核心兼容适配与 `0.2.x` 退坡清理后，仍需预先明确一项中长期路线决策：

1. **可跟进的新宿主扩展点**：`0.4.0` 引入了 `ctx.settingsNavigation.open({ section })`、会话永久删除事件 `workspace/session-deleted`、`LlmFailure` / `finish` chunk 的 `traceId` 与 `requestId`、`ui-plugin-manager` 新槽位与 `ctx.pluginChanges`、以及 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })` 等，需要明确哪些纳入跟进清单、哪些暂不引入。

## Proposal

### 阶段二：按需跟进的新特性清单（独立立项、不阻塞 0.4.0 兼容）

以下特性不构成兼容性冲突，按用户价值排期分批评估，单项落地时另立或更新对应决策记录：

1. **接入 `ctx.settingsNavigation.open({ section: 'token-usage' })`（优先推荐）**：在侧栏摘要卡片、主面板或插件配置页提供直达「设置 → Token 用量」的轻量入口（可选注入，旧宿主静默隐藏）。
2. **监听 `workspace/session-deleted` 清理失效派生状态（推荐）**：宿主现支持永久删除会话并广播 `{ sessionIds }`；本插件应保持历史账本金额完整（不删除已发生消费的 JSONL 行，延续 `sync.ts` 保护原则），但可监听该事件清理 `sessions.json` 中过期的上下文健康快照、内存缓存与跳转失效状态。
3. **请求池透出 `traceId` / `requestId`（推荐）**：`0.4.0` 在 `StreamChunk('finish')` 与 `LlmFailure` 中透出 `x-ds-trace-id` / `x-ds-request-id`，可在实时请求池（`RequestPool`）详情中按需展示，方便用户排查 DeepSeek / 供应商请求异常。
4. **消费 `ctx.pluginChanges.bundle('@laoyuehanni/dsh-token-usage')`（低优观察）**：在宿主正在升级或重载本插件包时暂停前端轮询/防抖拉取，减少过渡期瞬时 404/503 噪音。
5. **适配 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })`（低优观察）**：右栏被用户折叠后，再次点击主列「停靠到右栏」时自动揭示并聚焦该 tab，替代手工展开。
6. **暂不跟进项**：`dsh-auxiliary-model` 槽位绑定（本插件自身不发起辅助 LLM 调用）、`sessionSearch` 流式检索（用量页已有本地维度索引）、`ctx.commandUi`（暂无斜杠命令需求）、`plugins.detail.*` 自定义详情壳（既有 `plugins.bundle.config` 已满足且兼容旧宿主）。

## Alternatives considered

- **在 `0.4.0` 正式版发布前就一次把阶段二全部新扩展点硬接入主入口** —— 否决。阶段二特性均为可选体验增强且部分接口仍在演进中，采用特征探测按需独立立项接入，可在不引入回归风险的前提下保持 `0.3.x` / `0.4.x` 双代兼容。
- **直接接入宿主 `dsh-auxiliary-model` 槽位或 `plugins.detail.*` 自定义详情壳** —— 否决。本插件不发起辅助模型调用，且既有 `plugins.bundle.config` 已完整承载插件设置，额外定制会引入不必要的维护成本。

## Acceptance criteria

- **阶段二（可选新特性）**：每一项跟进特性均通过可选特征探测接入，旧宿主下静默降级且不破坏既有测试，并各自附带独立单测与决策记录。

## Risks

- **`0.4.0` 候选期接口演进风险**：在正式版发布前，宿主仍可能微调新扩展点签名（如 `settingsNavigation`、`workspace/session-deleted`、`pluginChanges`），阶段二特性须在目标接口稳定后再接入。
