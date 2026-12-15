# DR: 配额查询错误的结构化原因字段与前后端兼容约定

Status: implemented

## Problem

配额查询的 Wire 错误结构 `QuotaError` 此前仅携带粗粒度的 6 项 `kind`（`auth | no-credential | signed-out | http | network | parse`）与一条自由文本 `message`，导致三个长期痛点：

1. **不同故障语义被压平**：HTTP `401`（密钥无效）与 `403`（权限不足）、`429`（限流）与 `404`（接口失效）与 `5xx`（服务端故障）与 HTTP 200 业务错误、请求超时与断网/本地网关不可达与宿主账号余额服务失败、非 JSON 响应（代理/网关 HTML 拦截页）与字段缺失与插件内部未捕获异常，全部混在同一 `kind` 中，前端无法给出对应排查建议。
2. **原始底层异常裸露给最终用户**：前端不得不把 `error.message` 直接拼接进主句括号，导致用户看到 `Unexpected token '<'`、`The operation was aborted due to timeout`、`missing "data.limits" array` 等内部英文技术信息。
3. **按钮主态与弹层状态脱节**：查询失败时输入栏配额按钮仅渲染无色空环、悬停提示退化为泛泛的「供应商配额」，用户无法在不点开弹层的情况下感知凭据缺失、未登录或查询失败。

同时，配额后端与浏览器端可能在不同版本间短暂错配，Wire 协议扩展必须保持双向兼容，不能破坏旧版客户端或既有单测契约。

## Decision

> [!NOTE]
> 本决策中 `errorDetail` 次要排错行的展示已被 [DR: 配额查询失败界面只展示友好主文案](./2026-12-15-quota-error-friendly-copy-only.md) 取代（2026-12-15）；结构化 `reason`、`kind` 回退与 `errorText` 主文案映射仍生效。

1. **在 `QuotaError` 上以可选字段扩展结构化诊断语义（[src/wire.ts](../../../src/wire.ts)、[src/quota/types.ts](../../../src/quota/types.ts)）**：
   - 保留 `QuotaErrorKind` 原有 6 项联合与 `message: string` 语义完全不变；
   - 新增 14 项稳定枚举 `QuotaErrorReason`（`missing-credential`、`signed-out`、`unauthorized`、`forbidden`、`rate-limited`、`endpoint-not-found`、`server-error`、`provider-error`、`timeout`、`unreachable`、`account-service-failed`、`invalid-json`、`unexpected-shape`、`internal`）；
   - 在 `QuotaError` 与 `QuotaQueryError` 上新增全部可选字段 `reason?`、`httpStatus?`、`providerCode?`、`credentialEnv?`。
2. **传输层与编排层统一归因（[src/quota/http.ts](../../../src/quota/http.ts)、[src/quota/quota-service.ts](../../../src/quota/quota-service.ts)）**：
   - `fetchJson` 识别超时/中止信号（`timeout`）与普通传输错误（`unreachable`），细分 `401/403/429/404/5xx` 与其余非 2xx，区分 `response.json()` 失败（`invalid-json`）与字段断言失败（`unexpected-shape`）；
   - `QuotaService` 对 `no-credential` 附带 `reason: 'missing-credential'` 与 `credentialEnv`，在 `toQuotaFailure` 中对缺省 `reason` 的 `QuotaQueryError('parse', ...)` 补 `unexpected-shape`，并将非 `QuotaQueryError` 未知异常标记为 `reason: 'internal'`（保留 `kind: 'parse'` 兼容旧客户端）；
   - `deepseek-account`、`zhipu`、`minimax`、`magpie` 适配器分别透传 `signed-out`、`account-service-failed` / `timeout` 与 `provider-error`（附带上游业务码 `providerCode`）。
3. **前端分层文案、次要排错行与主态反馈（[src/client/QuotaButton.tsx](../../../src/client/QuotaButton.tsx)、[src/client/locales.ts](../../../src/client/locales.ts)）**：
   - 优先按 `error.reason` 渲染自然、带可操作排查指引的双语主文案；当老 Host 未下发 `reason` 时自动回退到按 `error.kind` 映射；
   - 仅对有额外排错价值的错误（`provider-error`、`unreachable`、`unexpected-shape`、`invalid-json`、`internal` 及老 Host 兜底）且 `message` 非空、非纯重复 HTTP 状态串时，在主文案下方以最多 2 行截断的淡色次要行（`.errorDetail`）展示精简细节；（该展示已于 2026-12-15 移除，见顶部 NOTE）
   - 失败态下按钮触发器使用主题语义警示色（配置/登录缺失用 `icon-warn`，查询失败用 `icon-error`）并在悬停 Tooltip 中直接点明供应商名与状态；未发起上游请求的 `no-credential` / `signed-out` 隐藏弹层头部「更新于」时间戳。

## Alternatives considered

- **纯前端用正则解析 `error.message`（如匹配 `HTTP 429` / `timeout`）**：输在不可靠且有盲区——HTTP 200 业务错误、各运行时的本地化/底层网络异常文本、宿主账号余额服务 `failed`、以及插件内部未捕获异常无法靠正则稳定区分，强行匹配会把传输细节耦合进 UI 层。
- **直接把 `QuotaErrorKind` 扩展成 14 项枚举**：输在破坏向后兼容——旧版客户端对 `error.kind` 做穷尽 `switch`，新增 `kind` 字面量会导致旧前端落入未处理分支；保持原有 6 项 `kind` 不变、通过可选 `reason` 细化则实现了新老 Host/Client 双向透明兼容。

## Consequences

- 代价：Wire 响应的 `QuotaError` 增加最多 4 个可选元数据字段，前端维护一份 `QuotaErrorReason` 与旧 `QuotaErrorKind` 双层文案映射表。
- 换来：用户面对凭据缺失、未登录、鉴权失效、限流、超时、代理拦截或套餐结构变化时能直接读懂原因并按提示排查，同时保留精简排错细节（该细节行已于 2026-12-15 移除，见顶部 NOTE）且不破坏任何已有客户端或适配器单测契约。
