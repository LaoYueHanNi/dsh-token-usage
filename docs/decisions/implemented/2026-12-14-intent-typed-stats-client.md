# DR: 用本地查询意图区分统计响应契约与运行时解码

Status: implemented

## Problem

`/token-usage/stats` 通过 `scope` 与 `fields` 组合服务五种结构不同的响应：全局分析（`whole/full`）、供应商选择（`whole/providers`）、轻量胶囊（`session/chip`）、会话详情（`session/session`）以及旧客户端会话全量（`session/full`）。此前共享层仅用二分支 `StatsPayload` 和宽泛的 `UsageSummary` 承接，导致：

1. 服务端 `slimSessionPayload` 返回 `unknown`，`providers` / `chip` / `session` / `session/full` 构造点缺少编译期 `satisfies` 校验。
2. 客户端四处取数入口各自手写 `fetch` 与松散的 `typeof value.total === 'object'` 检查，既会放行错 `scope` 或缺字段响应，也掩盖了在 `fields=session` 上误读永不返回字段（如 `UsageView` 读取 `summary.byHour`）的编译期漏洞。
3. 模块级快照缓存同时存放 `fields=session` 与 `fields=chip` 时共用同一 `UsageSummary` 类型，无法在编译期阻止将精简 `chip` 写回会话详情槽位。

## Decision

保持既有 `/token-usage/stats` 路径、查询参数与线上 JSON 响应结构不变，仅在共享类型层与客户端边界收紧契约：

- **五种精确响应类型（`src/wire.ts`）**：抽出公共计价状态与总额接口（`StatsPricingStatusFields`、`StatsCostTotalsFields`），定义 `WholeStatsPayload`、`ProvidersStatsPayload`、`SessionChipStatsPayload`、`SessionDetailStatsPayload`（继承 `SessionChipStatsPayload`）与 `SessionFullStatsPayload`，更新 `StatsPayload` 为五分支联合；另提供 `WholeStatsView` 保留旧宿主省略 `projectRows` 时的可选回退语义，并保留 `UsageSummary` 供旧测试与外部类型兼容。
- **服务端构造点编译期校验（`src/stats-route.ts`）**：五处响应构造点全部使用 `satisfies` 对齐对应精确类型，`slimSessionPayload` 返回精确联合类型。
- **本地意图辨别的统一客户端与 `unknown` 解码器（`src/client/stats-client.ts`）**：以仅在本地存在的 `intent` 字段（`'whole' | 'providers' | 'chip' | 'session'`）推导 `fetchStats` 返回类型，统一 URL 编码、`Accept` 请求头、`AbortSignal` 透传、HTTP 状态检查与运行期解码。解码器校验必需字段类型、数组结构与有限数字，显式拒绝错误 `scope` 使调用方进入错误态且不写缓存；对可选新字段及旧宿主差异走兼容路径（`providers` 从旧宿主全量响应中仅挑选合法 `byProvider` 与 `providerNames`，缺少该维度时交由弹窗降级管理已配置键；`whole` 保留 `projectRows === undefined` 以便折叠 `sessionRows`）。
- **缓存类型单向隔离（`src/client/usage-view-cache.ts`）**：`viewCache` 约束为 `SessionDetailStatsPayload`，`costPillSelfCache` 约束为 `SessionChipStatsPayload`。`SessionDetailStatsPayload` 作为超集可单向投影给 `CostPill` 的 `self` 读取路径，反向写入在编译期禁止。

## Alternatives considered

- **在线上 JSON 响应中新增 `intent` 判别字段** —— 会改动线协议且无法兼容旧版 DSH 宿主；由调用方本地查询对象推导返回类型与解码器即可在零线协议变更下获得同等类型安全。输。
- **把客户端缺省字段统一填充为空数组/空对象以复用单一 `UsageSummary`** —— 会掩盖接口误用并在轻量胶囊路径伪造 `byModel` 或 `pricing`，破坏“缺什么就不能假设存在”的契约边界。输。
- **把 `wire.ts`、`stats.ts`、`UsageView.tsx` 的物理拆分与协议收紧放在同一轮** —— 混合大范围搬移与契约改造会增加回归定位成本，大文件拆分推迟到契约稳定后独立执行。输。

## Consequences

- 代价：客户端新增 `src/client/stats-client.ts` 运行时解码层，测试夹具需提供真实协议字段（如 `CostedModelRow.cost` 与合法 `CNY`/`USD` 币种）。
- 换来：编译期直接拦截跨形态误读（实施阶段已即时发现并移除了 `UsageView.tsx` 对 `byHour` 的死字段访问），所有入口共享一致的取消、错误态与旧宿主降级语义，且不污染线上 JSON 契约。
- 相关决策：[用量明细弹窗快照缓存](./2026-12-04-cost-pill-panel-snapshot-cache.md)、[小时趋势沿用逐请求费率身份](./2026-12-14-hourly-rate-aggregation.md)。
