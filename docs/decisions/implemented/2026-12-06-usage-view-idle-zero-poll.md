# DR: UsageView 空闲态零轮询与单会话统计热路径裁剪

Status: implemented

## Problem

会话用量页（`UsageView`）此前为兜底捕获尚未落盘的 `waiting` / `streaming` 在途请求，在页签可见时即使会话完全空闲也会每 5 秒串行轮询一次 `/token-usage/stats?fields=session`（见 [DR: 会话请求池](./2026-10-25-session-request-pool.md) 与 [DR: 生成中请求的实时输出与滑窗速度估算](./2026-12-01-live-streaming-speed-estimation.md)）。而 `fields=session` 并非轻心跳，每次请求均会完整重算会话统计、请求池、上下文健康与曲线并触发整页重渲染；同时后端 `/token-usage/stats` 在 `scoped` 路径（`fields=session` / `fields=chip`）下仍无条件执行仅整站看板才消费的全站 `buildSessionRows`，且 `fields=chip` 仍计算未返回的 `requestSeriesSplitOf`。挂停在用量页空闲时既持续唤醒 CPU，也会在用户突然发出新请求时承受最长 5 秒的 `waiting` 显现延迟。

## Decision

- **接入宿主运行态投影实现空闲零轮询（`src/client/UsageView.tsx`、`src/client/session-stats.ts`）**：
  - `UsageViewProps` 接入宿主 `conversation.view` 标准 slot 已下发的可选 `useSession`（从 `@deepseek-ai/dsh-api-session-controller/client` 读取 `SessionSnapshot.running`，不升级任何 DSH 依赖，兼容 `>=0.2.1-rc.3` 及 `0.2.2-rc.5`）；通过模块级 `USE_SESSION_FALLBACK` 保持 Hook 调用顺序无条件稳定。
  - 新增纯函数 `hasScopedRunningSession`：按当前查看的 `scopeIds` 综合判定活跃态——当前主会话读取实时 `useSession(s => s.running)` 与镜像 `running`，范围覆盖子会话或钻取子会话时读取镜像 `running` 与 `projectionValues.subagentTiming.active`。
  - 当 `useSession` 可用且 `hasStreaming`、`hasActive` 与 `scopedRunning` 均为 `false` 时，不再调度任何定时轮询（0 请求）；活跃期继续保持串行 `500ms`（`streaming`）/ `1_000ms`（`running` 或 `waiting`）节奏。
  - 增加同 `scopeKey` 下的 `scopedRunning` 边沿唤醒：由 `false → true` 时立即拉取（`waiting` 行 0 延迟显现），由 `true → false` 时立即补发一次收尾拉取（捕获取消或报错等未产生新 token 事件的终止态）；若边沿跳变发生在某次拉取在途期间，通过 `pendingEdgeRefreshRef` 排队，待当前请求结算后立即补刷而不取消在途请求。
  - 未传入 `useSession` 的独立调用或旧降级宿主保留原 5 秒空闲兜底轮询。
- **裁剪后端 `scoped` / `chip` 热路径无用计算（`src/stats-route.ts`）**：
  - `buildSessionRows` 与 `projectRowsOf` 仅在 `scoped === undefined`（`scope: 'whole'` 整站看板）时计算，单会话/子树 `fields=session` 与 `fields=chip` 请求完全跳过全站历史会话折叠与排序。
  - `requestSeriesSplitOf` 及 `slimSessionPayload` 内的分桶/序列构造仅在 `fields !== 'chip'` 时执行，`CostPill` 高频请求的 `fields=chip` 路径直接早退返回精简载荷。

## Alternatives considered

- **在 `UsageView` 中强依赖额外包（`@deepseek-ai/dsh-token-meter` / `@deepseek-ai/dsh-subagent`）并把 `engines.dsh` 抬升至 `0.2.2-rc.5`** —— 被放弃：所需 `useSession`、`running` 与 `subagentTiming` 均从 `0.2.1-rc.3` 起原生可用，采用结构化投影类型即可零依赖升级落地，不强迫老 RC 用户升级宿主。
- **新增后端 SSE / WebSocket 推送通道替代活跃期 500ms/1s 轮询** —— 被放弃：活跃期单会话串行轮询开销低且天然避免断线重连状态机与反压复杂度；真正浪费资源的是长时挂页的空闲 5s 轮询，接入宿主已有运行态推送即可零协议成本根治。
- **彻底删除无 `useSession` 时的 5 秒兜底轮询** —— 被放弃：保留降级分支成本仅一行三元判断，可确保不传 `useSession` 的独立测试和极老宿主不退化为永久静态快照。

## Consequences

- 代价：`UsageView` 增加 1 个边沿触发 `useEffect` 与 `pendingEdgeRefreshRef` 状态协调；极少数完全不触发主/子会话 `running` 的独立旁路辅助调用（如空闲期手动触发的孤立后台调用）需等 `freshnessKey`（`updatedAt` / `sessionStats` / `tokenUsage`）或切回页面可见时刷新，不再靠每 5 秒无条件轮询碰运气。
- 所得：真实宿主下停留在空闲 `UsageView` 时请求数、后端重算与 React 重渲染全部归零；新请求启动后 0 延迟显现 `waiting` 状态；同时所有 `fields=session` 与 `fields=chip` 请求均跳过全站 `buildSessionRows`，`fields=chip` 额外跳过序列分桶计算，活跃期与高频胶囊刷新均显著更轻。
