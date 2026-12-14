# DR: 用量明细弹窗（CostPill）重开保留快照并复用模块缓存

Status: implemented

## Problem

在底部 composer dock 点击费用胶囊打开「用量明细」面板（`src/client/CostPill.tsx`）时，每当用户关闭再重新打开面板，第一帧都会先显示占位的 `…`（本会话行右侧与按模型区域单行 `…`），随后等 `/token-usage/stats` 返回多行模型才从窄突然撑高，造成明显跳变。排查根因如下：

1. **关闭面板主动覆盖旧快照为 `null`**：`detailRes`（`subtree` + `fields=session`）与 `selfRes`（`self` + `fields=chip`）此前直接使用 `useAsyncResource` 且把 `open` 放进依赖数组，回调写成 `open ? fetchSummary(...) : Promise.resolve(null)`。每次关闭面板时 `open` 变为 `false`，反而让 `silentAfterFirst: true` 把已解析的快照覆盖成 `null`；下次点击打开时，在异步请求返回前保留的"上一份就绪值"正是 `null`，导致即便同一组件未卸载、会话无新请求也必然退回 `…` 跳变并重复发请求。
2. **未接入模块级快照缓存**：[UsageView](../../../src/client/UsageView.tsx) 已通过 [usage-view-cache](../../../src/client/usage-view-cache.ts) 缓存最近 32 条会话的 `tree` / `session` 摘要，而 `CostPill` 面板两路读取未读写该缓存，切换会话或从「用量」页签切回后首次点开也会再次经历 `…` 跳变。

## Decision

> [!NOTE]
> 本决策部分延续并补充 [DR: 用量 pill 进 composer 下方 dock，右上角小组件退役](./2026-09-25-usage-pill-in-composer-dock.md) 与 [DR: 会话用量页首屏消除闪屏](./2026-12-04-usage-view-first-paint-no-flash.md) 的会话缓存设计。

允许"当前会话从未获取过面板快照的首次冷点开"保留 `…` 懒加载，消除**关闭重开**与**切回重挂载**时的重复跳变与冗余请求：

1. **关闭面板保留快照，同指纹重开跳过请求（`src/client/CostPill.tsx`）**：
   - 将面板两路读取从 `useAsyncResource` 的 `Promise.resolve(null)` 改为专用 `useLazyCachedSummary`：关闭面板（`open=false`）仅中止未完成的在途请求，绝不把已持有的快照覆写为 `null`。
   - 维护组件级已结算指纹 `sessionId + debouncedFreshnessKey + associationTick`。指纹相同则重开时直接复用快照。会话用量更新时复用旧快照并静默刷新。计价变更时，已打开的明细静默刷新，关闭的明细等到下次打开再请求。
   - 切换 `sessionId` 时同步回退到目标会话的缓存或 `null`，绝不把上一会话数据渲染进新会话面板。
2. **复用并扩展模块级 LRU 缓存（`src/client/usage-view-cache.ts`）**：
   - 抽取共享泛型 `createSummaryLruCache<T>` 工厂维护两个上限为 `32`（`USAGE_VIEW_CACHE_MAX_ENTRIES`）的内存 LRU 缓存：`CostPill` 的 `detail`（`subtree` + `fields=session`）与 `UsageView` 的 `'tree'` 槽双向共享 `SessionDetailStatsPayload`；`CostPill` 的 `self`（`self` + `fields=chip`）存入独立的 `costPillSelfCache`（`SessionChipStatsPayload`，读取时可单向回退投影 `UsageView` 的 `'session'` 详情超集，编译期禁止将精简 `chip` 写回 `'session'` 槽位，见 [用本地查询意图区分统计响应契约与运行时解码](./2026-12-14-intent-typed-stats-client.md)）。
   - [计价变更发布端](../../../src/client/pricing-associations.ts) 在广播前调用 `clearUsageViewCache()` 同步清空两个缓存；设置表单（`src/client/card-form.ts`）保存 `pricingRegion`、`budget` 或 `path` 后同样触发清缓存与刷新广播。挂载中的 `CostPill` 收到事件后刷新胶囊，主轮询与明细请求返回时均核对取消信号与计价修订号，防止旧请求补回已清空的缓存。

## Alternatives considered

- **始终只在触发胶囊的 `fields=chip` 里下发完整 `byModel` 与 `self` 拆分**：能够消除哪怕全生命周期第一次点击的 `…` 跳变，但会让每个会话日常轮询（每轮请求 250ms 去抖后都打）携带冗余模型明细与两次服务端聚合；用户已明确接受首次冷点开的一下展开，不必为罕见的首次点击放大常驻轮询开销。输。
- **直接把 `CostPill` 的 `self` (`fields=chip`) 写入 `usage-view-cache` 的 `'session'` 键**：`UsageView` 的 `'session'` 键要求完整的 `fields=session` 载荷（含 `byModel`、`requestSeries`、`requestDetails` 等），混入精简 `chip` 载荷会导致切到「用量」页签时缺字段；独立 `costPillSelfCache`（仅在读取时单向回退读 `'session'`）彻底隔离写污染。输。
- **保留 `useAsyncResource` 并在 `!open` 时返回永不 resolve 的 `Promise`**：能避开写入 `null`，但会悬挂空 Promise 闭包且仍会在每次重开时重新触发一次无意义请求，不如专用状态清晰可控。输。

## Consequences

- 代价：`usage-view-cache.ts` 额外常驻最多 32 条轻量 `self` `chip` 快照。测试隔离（`tests/cost-pill.client.spec.tsx`）在用例前后调用 `clearUsageViewCache()`。
- 换来：仍有可复用快照时，重开明细或切页重挂载后打开，首帧可直接显示模型列表与本会话拆分。指纹相同的重开可省下重复请求。
