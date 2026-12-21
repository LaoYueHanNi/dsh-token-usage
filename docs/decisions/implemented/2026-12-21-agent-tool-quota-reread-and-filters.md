# DR: `token_usage_stats` Agent 工具扩展配额余量、工具重读与多维过滤

Status: implemented

## Problem

在 [DR: UTF-8 BOM CSV 导出路由与默认关闭的 Agent 只读自查工具](../implemented/2026-12-06-csv-export-and-readonly-agent-tool.md) 落地后，插件陆续新增了[全局「订阅额度」总览](../implemented/2026-12-11-global-quota-overview-tab.md)、[工具与 MCP 重读量排行](../implemented/2026-12-18-tool-mcp-token-attribution.md)与[大屏供应商筛选联动](../implemented/2026-12-19-dashboard-provider-filter-and-quota-expansion.md)。但 `token_usage_stats` 工具仍停留在初始能力集合：

1. **无法回答配额与工具重读问题**：用户在对话里无法直接询问 Agent“各家供应商还剩多少余额/额度”或“哪个工具/MCP 拖垮了上下文缓存”。
2. **缺少常用过滤维度**：工具仅支持按时间与会话范围切片，无法按 `project` / `provider` / `model` 精准过滤，导致 Agent 查询单项目或单供应商账单时必须拉取全量分组再自行过滤，浪费上下文 Token。
3. **跨子组件边界与安全约束**：[配额子组件](../implemented/2026-12-02-quota-subcomponent.md)（`token-usage-quota`）独立持有凭据读取与外部网络查询能力，主插件与 Agent 工具绝不能反向依赖该子组件或直接接触 API 密钥，也绝不能在普通统计调用时隐式触发外部配额网络请求，更不能把上游原始报错体或环境变量名泄露进模型上下文。

## Decision

1. **单向只读配额桥接（[src/context-health/contract.ts](../../../src/context-health/contract.ts)、[src/quota/plugin.ts](../../../src/quota/plugin.ts)、[src/index.ts](../../../src/index.ts)）**：
   - 沿用 `token-usage-context-health` 已验证的单向服务契约，在 `TokenUsageCoreService` 上新增 `registerQuotaProvider(provider: QuotaSnapshotProvider): () => void`。
   - `token-usage-quota` 仅在 `enabled: true` 时通过 `ctx.inject(['tokenUsageCore'], ...)`（不加入顶层静态 `inject`）注册只读 `getOverview` 提供方，底层调用 `quotaService.snapshotAll({ forceRefresh: false, provider })` 复用既有 45 秒 TTL 缓存与并发去重；子组件关闭或卸载时由 Cordis `effect` 自动清理并回退为 `{ status: 'disabled' }`。
   - 主插件与 Agent 工具全程不接触任何 API 密钥或上游凭据。
2. **扩展 `token_usage_stats` 维度、过滤与脱敏契约（[src/agent-tool.ts](../../../src/agent-tool.ts)）**：
   - **过滤参数**：新增可选 `project`（仅 `scope: 'global'` 允许，支持 `__untitled__`）、`provider`（支持 `__missing__`，并同步收敛配额查询）与 `model`（按 canonical 别名匹配），直接透传给共享 [src/stats-query.ts](../../../src/stats-query.ts) 的 `loadCostedStats`，并在输出中按需回显 `filters`。
   - **配额查询（`groupBy: 'quota'` 或 `includeQuota: true`）**：默认关闭、零额外网络请求；仅在显式请求时读取配额快照，受 `limit`（1–20）截断保护，并按 [DR: 配额查询失败仅保留友好提示文案](../implemented/2026-12-15-quota-error-friendly-copy-only.md) 的脱敏原则仅输出归一化 `errorKind` / `errorReason` / `httpStatus`，剥离 `error.message`、`providerCode`、`credentialEnv` 与内部 `pool` 字段；非取消异常降级为 `status: 'unavailable'`。
   - **工具/MCP 重读排行（`groupBy: 'tool_reread'`）**：受 `contextHealthEnabled` 门控（关闭时返回 `{ status: 'disabled' }`）；`current_session` 复用单次 `contextHealth` 快照的 `toolAttribution`，`global` 复用 [src/tool-attribution.ts](../../../src/tool-attribution.ts) 的 `buildGlobalToolAttributionOverview` 按日切片聚合与币种换算，仅输出纯元数据标量，严格剥离 `callId`、`topCalls` 及任何入参/路径/正文。
   - 全部新增输出节点维持 `additionalProperties: false` 严格 JSON Schema 闭环，并同步更新插件配置卡的中英文范围提示（[src/client/locales.ts](../../../src/client/locales.ts)）。

## Alternatives considered

- **拆分为 `token_usage_quota` 与 `token_usage_tool_reread` 两个独立 Agent 工具** —— 输在常驻 Tool Schema 体积：开启 `agentToolEnabled` 后每新增一个工具都会在每轮模型请求中增加额外的工具定义与描述 Token；在现有 `token_usage_stats` 内扩展 `groupBy` 枚举与轻量过滤参数，能以极小的 Schema 增量提供完整自查能力，且继续享受统一的一键热开关控制。
- **在普通 `token_usage_stats` 调用中默认附带 `quota` 快照** —— 输在延迟与外部网络噪音：大多数账单查询并不需要触碰上游配额接口，默认附带会引入不必要的网络超时风险与上下文体积膨胀；改为仅当 `groupBy === 'quota'` 或显式 `includeQuota: true` 时按需读取缓存。
- **让主插件直接导入 `QuotaService` 或把 `token-usage-quota` 写进主插件 `inject`** —— 输在子组件隔离边界：会破坏 [DR: 供应商配额拆分为可独立关闭的子组件](../implemented/2026-12-02-quota-subcomponent.md) 建立的零密钥访问与可独立启停边界；单向 `tokenUsageCore.registerQuotaProvider` 保持零循环依赖与完全可热卸载。

## Consequences

- 代价：`token_usage_stats` 的参数与输出 Schema 略有增加（仅在用户主动勾选 `agentToolEnabled` 时注入模型，默认仍为零开销）；`TokenUsageCoreService` 增加一个只读注册方法 `registerQuotaProvider`。
- 换来：对话中的 Agent 可在单一并发安全只读工具内完成按项目/供应商/模型精准查账、查各家实时缓存配额余量以及定位高重读消耗的工具与 MCP 服务，全程保持严格脱敏、零凭据暴露与跨子组件独立启停能力。
