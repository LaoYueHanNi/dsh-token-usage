# DR: DSH 0.4.0 可选新特性跟进提案

Status: proposed

## Problem

> [!NOTE]
> 本提案原“阶段一：DSH `0.4.0-alpha.2` 必选兼容与失准修复（全部 6 项）”已落地于 [DSH 0.4.0-alpha.2 兼容与失准修复](../implemented/2026-12-26-dsh-0-4-compat-adaptation.md)；原“阶段三：放弃 `0.2.x` 运行时支持”已落地于 [废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1](../implemented/2026-12-27-drop-dsh-0-2-runtime-and-upgrade-baseline.md)；`0.4.0-rc.1` 已稳定存在的宿主闭环能力（`conversation.blocks` 预算锁定、`inspectRequest` 直跳 Trajectory、`subagentAddress` + `openSession` 子代理直跳、5 类后端实时缓存失效事件以及请求池 `requestId`/`traceId`/`status`/`providerRetryAfterMs`/`FinishReason.maxTokens` 排障字段）已落地于 [DSH 0.4 宿主闭环](../implemented/2027-01-02-dsh-0-4-host-integration-loop.md)。
>
> **勘误（2027-01-02 核实 `0.4.0-rc.1` 真实 `.d.ts`）**：本提案此前预估的 `ctx.settingsNavigation`、`ctx.pluginChanges`、`workspace/session-deleted` 及 `ui-sidebar-right` 的 `focus(tabId, { reveal: true })` 在 `0.4.0-rc.1` 发布包类型声明中均**不存在**。本提案仅保留对未来若宿主正式版重新引入上述扩展点时的持续观察。

DeepSeek Harness 已进入 `0.4.0` 候选发布周期（当前基准 `0.4.0-rc.1`）。在完成核心兼容适配、`0.2.x` 退坡清理以及 `0.4.0-rc.1` 真实宿主闭环后，仍需保留一份轻量观察清单，明确尚未在 `0.4.0-rc.1` 出现的远期宿主扩展点如何评估：

1. **待宿主发布确认的远期扩展点**：若后续 `0.4.x` / `0.5.x` 宿主实际发布设置直达导航、会话永久删除事件、插件热更新状态流或右栏聚焦揭示选项，需要按真实 `.d.ts` 声明再决定是否接入，而非依据早期草案假设编程。

## Proposal

### 阶段二（余项观察）：尚未在 `0.4.0-rc.1` 发布的远期宿主扩展点

以下能力在 `0.4.0-rc.1` 的 `.d.ts` 声明中均不存在，暂不实现；待未来宿主版本正式发布对应 API 后再以特征探测评估立项：

1. **设置页直达导航（原草案 `ctx.settingsNavigation`，`0.4.0-rc.1` 不存在）**：若未来宿主暴露标准设置导航服务，可在侧栏摘要卡片与主面板补充轻量入口（当前已由 `pluginNavigation.openBundle` 承担插件配置页直达）。
2. **会话永久删除清理事件（原草案 `workspace/session-deleted`，`0.4.0-rc.1` 不存在）**：若未来宿主新增会话永久删除广播事件，继续坚持不删除已发生消费的 JSONL 账本行，仅按需清理过期的派生上下文健康快照与内存缓存。
3. **插件升级状态流（原草案 `ctx.pluginChanges`，`0.4.0-rc.1` 不存在）**：若未来宿主提供按包名订阅升级/重载周期的服务，可在重载窗口暂停前端轮询以减少瞬时 404/503 噪音。
4. **右栏折叠自动揭示（原草案 `ui-sidebar-right` `focus(tabId, { reveal: true })`，`0.4.0-rc.1` 不存在）**：若未来宿主右栏 API 增加揭示选项，再适配停靠时自动展开已折叠右栏。
5. **暂不跟进项**：`dsh-auxiliary-model` 槽位绑定（本插件自身不发起辅助 LLM 调用）、`sessionSearch` 流式检索（用量页已有本地维度索引）、`ctx.commandUi`（暂无斜杠命令需求）、`plugins.detail.*` 自定义详情壳（既有 `plugins.bundle.config` 已满足且兼容旧宿主）。

## Alternatives considered

- **在 `0.4.0` 正式版发布前就一次把阶段二全部新扩展点硬接入主入口** —— 否决。阶段二特性均为可选体验增强且部分接口仍在演进中，采用特征探测按需独立立项接入，可在不引入回归风险的前提下保持 `0.3.x` / `0.4.x` 双代兼容。
- **直接接入宿主 `dsh-auxiliary-model` 槽位或 `plugins.detail.*` 自定义详情壳** —— 否决。本插件不发起辅助模型调用，且既有 `plugins.bundle.config` 已完整承载插件设置，额外定制会引入不必要的维护成本。

## Acceptance criteria

- **阶段二（可选新特性）**：每一项跟进特性均通过可选特征探测接入，旧宿主下静默降级且不破坏既有测试，并各自附带独立单测与决策记录。

## Risks

- **`0.4.0` 候选期接口演进风险**：在正式版发布前，宿主仍可能微调新扩展点签名（如 `settingsNavigation`、`workspace/session-deleted`、`pluginChanges`），阶段二特性须在目标接口稳定后再接入。
