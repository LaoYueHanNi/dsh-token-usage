# DR: UTF-8 BOM CSV 导出路由与默认关闭的 Agent 只读自查工具

Status: implemented

## Problem

用户在财务报销、团队复盘或离线分析时需要将筛选后的 Token 与费用报表导入 Excel / BI 工具，现有看板仅支持页面查看，无法直接导出；同时，用户在对话过程中经常想直接询问 Agent“今天花了多少、当前会话上下文还健康吗、哪个项目消费最高”，此前只能手动切回用量页面查看。

落地这两项能力需要解决四个长期边界约束：

1. **导出完整度与统计口径一致**：前端 `UsageSummary.sessionRows` 仅包含 Top-N 截断结果且不含原始逐条请求记录；若在前端与服务端各写一套聚合逻辑，极易在 worktree 归属、子代理子树折叠、币种换算与模型别名定价上发生口径漂移。
2. **Excel 零乱码与防公式注入**：Windows Excel 直接双击打开无 BOM 的 UTF-8 CSV 会出现中文列头与会话标题乱码；同时，会话标题、项目目录名或模型名属于外部文本，若以 `=` / `+` / `-` / `@` 等字符开头，未经转义直接进入电子表格会构成 CSV 公式注入风险，而数值列又必须保持纯数字以便 Excel 直接求和与绘图。
3. **默认零 Schema Token 开销与不重启热开关**：每向模型注入一个 Tool Schema 都会增加所有会话的固定起步上下文开销（即 [DR: 上下文构成二级细拆与工具/注入分组](../implemented/2026-12-05-context-composition-breakdown.md) 所揭示的 Tools Schema 底座开销）。不需要对话自查的用户不应为此付费；用户开启或关闭开关后应通过 volatile 配置实时生效，关闭后下一轮模型请求完全不含该工具 Schema。
4. **严格只读与隐私/上下文体积边界**：自查工具不得读取或返回任何系统提示词、对话正文、工具输入输出正文或供应商密钥，且返回列表必须受条数上限约束，防止把大段统计数据倒灌撑爆上下文。

## Decision

1. **共享统计查询管线（[src/stats-query.ts](../../../src/stats-query.ts)）**：
   - 将 `/token-usage/stats` 的日期范围校验、项目归属（含 worktree 与子代理血统折叠）、`SessionMetaStore` 缓存、定价解析与 `loadCostedStats` 抽离为共享模块，供 `/token-usage/stats`、`/token-usage/export` 与 `token_usage_stats` 工具共用，确保三处读路径口径完全一致。
   - 三个入口共用真实公历日期校验。显式边界必须是 `YYYY-MM-DD` 格式的有效日期，双侧边界须满足 `from <= to`。HTTP 查询把空字符串视为缺省，Agent 保留预设补全、`custom` 双侧必填以及逐字段错误提示。
2. **服务端 UTF-8 BOM CSV 导出（[src/csv-export.ts](../../../src/csv-export.ts)、[src/export-route.ts](../../../src/export-route.ts)、[src/wire.ts](../../../src/wire.ts)）**：
   - `wire.ts` 声明 `EXPORT_PATH = '/token-usage/export'`、`EXPORT_KINDS`（`daily`、`project`、`model`、`session`、`provider`、`records`）与 `ExportLang`（`zh` / `en`）。
   - `csv-export.ts` 纯函数序列化 6 种双语报表：文件头显式写入 `\uFEFF`（UTF-8 BOM）与 `\r\n` 换行；`escapeCsvTextCell` 对首字符为 `=`、`+`、`-`、`@`、`\t`、`\r` 或去前导空白后以 `=`、`+`、`-`、`@` 开头的文本单元格前置单引号 `'` 并执行 RFC 4180 引号转义；数值列由 `formatCsvNumberCell` 输出纯 ASCII 数字（未定价模型或无 usage 账单的明细行留空，不谎称 `0.0000`）；`session` 维度基于全量 `allSessionRows` 导出不截断 Top-N；`records` 维度按时间升序最多导出最新 `50,000` 条并通过响应头 `x-token-usage-truncated: true` 告知客户端。
   - `export-route.ts` 复用 `routeRejection`（宿主 `admission` + 同源 `Sec-Fetch-Site` 双闸门）、`cache-control: no-store` 与 `x-content-type-options: nosniff`，在 `src/index.ts` 的 `ctx.inject(['webServer', 'connection'], ...)` 中挂载。
   - 前端 [ExportMenu.tsx](../../../src/client/ExportMenu.tsx) 挂载在 [TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx) 筛选栏尾部「价格表」左侧（空数据态及上下文分析页自动隐藏），通过 `fetch` → `Blob` → `<a download>` 触发下载并在 `finally` 中 `URL.revokeObjectURL`，请求失败走既有 `Toast` 提示而不跳转裸错误页。
3. **默认关闭、可热插拔的只读 Agent 工具 `token_usage_stats`（[src/agent-tool.ts](../../../src/agent-tool.ts)、[src/index.ts](../../../src/index.ts)、[src/client/card-form.ts](../../../src/client/card-form.ts)、[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)）**：
   - `Config` 新增 `.volatile()` 布尔字段 `agentToolEnabled`（默认 `false`），在插件配置卡的复选框区暴露开关并支持继承层覆盖语义。
   - 顶层 `export const inject` 保持不变，通过 `ctx.inject(['tools'], ...)` 可选接入宿主 `@deepseek-ai/dsh-tools`（按 [DR: 官方 @deepseek-ai/* 运行时依赖改声明为 peerDependencies](../implemented/2026-08-27-official-deps-as-peer.md) 纳入 `peerDependencies`）；在顶层 `ctx.on('loader/volatile-update', ...)` 驱动 `syncAgentTool()` 同步调用 `register()` / `dispose()`，且工具不声明 `guidance`，注销后下一 step 发往模型的 `request.tools` 完全移除该 Schema（零额外 Token 开销，无 retirement 提示注入）。
   - `token_usage_stats` 由 `defineTool` 定义，标记 `isConcurrencySafe: () => true`、`timeoutMs: 10_000` 并转发 `exec.signal`；支持 `range`、`from` / `to`、`groupBy`、`scope`（`global` / `current_session`，自动读取 `exec.agent.id`）、`sessionId`、`limit`（`1..20`，默认 `10`）以及后续扩展的 `project` / `provider` / `model` 过滤、工具重读与只读配额查询（详见 [DR: `token_usage_stats` Agent 工具扩展配额余量、工具重读与多维过滤](./2026-12-21-agent-tool-quota-reread-and-filters.md)），仅返回经过 `output.schema` 强校验的紧凑统计 JSON，绝不接触原文与凭据。

## Alternatives considered

- **汇总 CSV 直接在浏览器端拼装 `UsageSummary`、仅明细走服务端**：输在一致性与完整度——前端 `UsageSummary.sessionRows` 经过了 Top-N 截断，且在客户端重复实现费用/币种换算与防公式注入会分裂出两套维护面；统一由服务端 `/token-usage/export` 复用 `loadCostedStats` 一次解决 6 种粒度且保证账面严丝合缝。
- **前端用 `<a href="/token-usage/export?...">` 直接导航下载**：输在错误体验与状态控制——遇到 401/403/500 或网络中断时浏览器会离开当前页面显示裸错误响应，且无法检测 `x-token-usage-truncated` 头做友好提示或防连点。
- **默认开启 `token_usage_stats` Agent 工具**：输在无感起步成本——对于仅用可视化看板的用户，默认开启会让每个会话的每一轮模型请求都白白携带 ~220 tokens 的 Tool Schema；默认关闭并支持配置卡一键热启用更符合最小上下文占用原则。
- **将 `tools` 写入顶层静态 `export const inject`**：输在组合弹性——无 Agent 工具注册服务的极简或纯统计宿主会被静态依赖阻塞启动；使用 `ctx.inject(['tools'], ...)` 保持可选挂载即可在全环境下安全启动。

## Consequences

- 代价：`package.json` 的 `peerDependencies` 新增 `@deepseek-ai/dsh-tools`；服务端新增 `/token-usage/export` 路由，导出 `records` 维度时会读取并过滤缓存的原始记录（受 `50,000` 行上限保护）；用户首次使用对话自查前需在插件配置卡手动勾选启用。
- 换来：全 6 种维度（含全量会话与逐条明细）获得 Excel 双击零乱码且防公式注入的一键 CSV 导出，口径与页面 100% 同源；同时为有需要的用户提供并发安全、隐私隔离且默认零 Schema Token 开销的只读 Agent 自查能力。
