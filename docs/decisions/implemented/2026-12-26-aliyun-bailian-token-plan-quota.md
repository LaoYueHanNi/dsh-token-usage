# DR: 阿里云百炼 / 千问 Token Plan（个人版）自定义配额模板与零依赖 ACS3 签名

Status: implemented

## Problem

阿里云百炼 / 千问 Token Plan（个人版月度 Credits）的模型推理密钥（`sk-sp-*`）仅能调用推理数据面（`token-plan.<region>.maas.aliyuncs.com`、`coding(-intl).dashscope.aliyuncs.com`），无法查询个人版套餐用量与重置时间。要获取真实配额必须走两步控制面/控制台协议：先用阿里云 RAM `AccessKey ID` / `AccessKey Secret` 通过 `ACS3-HMAC-SHA256` 签名调用 Model Studio OpenAPI `GenerateCLIAccessToken` 换取短期 CLI Access Token，再携带该临时 Token 请求百炼控制台网关 `/cli/api.json` 查询 `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage`（及按需补充 `subscription` / `quota-config`）。

此外，阿里云 RAM 子账号落地时存在两层容易混淆的权限门槛——RAM 侧缺少 `modelstudio:GenerateCLIAccessToken` 与百炼控制台侧未勾选「智能体-操作」（`BailianGateway.Team.NotAuthorised` / `BailianGateway.AuthorityPolicies.NoPermission`）。如果仅笼统提示「无权访问」，用户很难定位到底缺哪一层权限。同时，本插件聚焦订阅套餐配额，不应涉足阿里云按量资金账户余额（如 `GetFundAccountAvailableAmount`），也不能依赖本机安装 `bailian-cli` 子进程或使用本地费率估算冒充真实余量。

## Decision

基于既有自定义配额模板基础设施（[DR: 插件设置内置可扩展「自定义配额查询」与火山方舟套餐接入](./2026-12-20-custom-quota-lookup-and-volcengine.md)），新增 `aliyun-bailian-token-plan` 模板：

1. **零外部依赖 `ACS3-HMAC-SHA256` 签名模块**：
   - 新增 [src/quota/aliyun-acs3.ts](../../../src/quota/aliyun-acs3.ts)，仅依赖 `node:crypto` 实现阿里云 OpenAPI V3 签名（对照 `modelstudioai/cli` 核实：`x-acs-action: GenerateCLIAccessToken`、`x-acs-version: 2026-02-10`、路径 `/modelstudio/cli/generateAccessToken`、空请求体 SHA-256 与 ASCII 排序签名头），并按 `region` 路由国内（`cn-*` → `bailian-cs.console.aliyun.com` / `BroadScopeAspnGateway`）与国际（如 `ap-southeast-1` → `bailian-singapore-cs.alibabacloud.com` / `IntlBroadScopeAspnGateway`）控制面与控制台网关。
2. **两步直连查询与内存临时 Token 缓存**：
   - 在 [src/wire.ts](../../../src/wire.ts) 的 `CustomQuotaTemplateId` 注册 `'aliyun-bailian-token-plan'`，并在 [src/quota/custom-templates.ts](../../../src/quota/custom-templates.ts) 实现两步直连：Step 1 换取临时 `cliAccessToken`；Step 2 查询 `zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage`，当主响应缺少总额、重置时间或套餐等级时按需并发补充 `subscription` 与 `quota-config`（辅助接口失败静默降级，不阻断主用量展示），最终归一为标准 `QuotaWindow`（`tier: 'monthly'`，含 `usedPercent`、`used`、`total`、`resetAt` 及可选 `planTier`）。
   - 临时 Token 仅在 Host 内存按 `provider` 与凭证/地域指纹缓存（默认最长 15 分钟且尊重上游过期时间），遇 HTTP 401 或信封 `NotLogined` 自动失效旧缓存并重换重试一次；更换/清除凭据、切换模板、删除规则或清空配额缓存时通过 `invalidateCustomQuotaTokenCache` 同步失效旧 Token；设置弹窗的「测试连接」以 `ephemeral: true` 运行，不读写生产缓存。
   - 所有出站请求保持 `redirect: 'error'`、透传 `AbortSignal`，错误信息脱敏且严禁将密钥或原始异常堆栈透出给前端。
3. **路由自动推荐与双层权限诊断**：
   - 在 `suggestCustomQuotaTemplate(baseUrl, provider)` 与模板的 `builtinProviders` 白名单中同时适配 DSH 内置千问 Token Plan 路由（`qwen-token-plan-cn`、`qwen-token-plan-individual-cn`、`qwen-token-plan`、`qwen-token-plan-individual`）及其默认域名（`token-plan.maas.qianwenaiapi.com`、`token-plan.maas.qwencloudapi.com`），并继续识别 `token-plan.<region>.maas.aliyuncs.com`、`coding.dashscope.aliyuncs.com`（`cn-beijing`）与 `coding-intl.dashscope.aliyuncs.com`（`ap-southeast-1`），自动放行已生效的内置千问路由并推荐该模板及 `region`（不误匹配按量 `dashscope.aliyuncs.com`，也不暴露其他未适配的内置供应商）。
   - 在 `QuotaErrorReason` 新增 `'aliyun-ram-policy-missing'` 与 `'aliyun-bailian-permission-denied'`，由 [src/client/quota-format.ts](../../../src/client/quota-format.ts) 映射为中英文精准排障指引。
   - 在 [src/client/CustomQuotaDialog.tsx](../../../src/client/CustomQuotaDialog.tsx) 中复用意图统一的 `HoverHint` `?` 图标收敛最小权限配置说明（`AliyunTokenPlanReadOnlyAccess` + `AliyunBSSReadOnlyAccess` + `modelstudio:GenerateCLIAccessToken` + 百炼控制台「智能体-操作」），不堆砌常驻说明小字。
4. **严格边界**：
   - 不查询阿里云按量资金账户余额（`GetFundAccountAvailableAmount`）；不派生 `bailian-cli` 子进程；不做本地费率估算兜底。

## Alternatives considered

- **通过子进程调用本机已安装的 `bailian-cli`（`bl usage token-plan`）**：引入外部二进制安装与版本漂移依赖，难以在 Host 沙箱与多账号场景下可靠隔离凭据，且进程启动开销远高于 Host 直连 HTTPS。
- **使用插件本地 Token 统计按费率估算 Credits 用量**：模型折扣、加量包与跨工具共用配额都会导致本地估算严重漂移，误导用户；不如只做真实上游查询并在权限缺失时给出明确排障指引。
- **把临时 `cliAccessToken` 持久化落盘或写入 `ctx.credentials`**：临时 Token 生命周期短且随时可由已存 AK/SK 无感重换，仅存 Host 内存既减少磁盘写入与状态同步复杂度，又缩小凭据暴露面。
- **在弹窗表单下方平铺长段 RAM 权限配置说明**：会显著拉高弹窗密度、破坏双栏紧凑布局；统一收敛至模板标签右侧共享 `HoverHint` `?` 图标，既保持界面克制又能随时查阅完整最小权限清单。

## Consequences

- **所得**：
  - 阿里云百炼 / 千问 Token Plan（个人版）用户可在插件内安全录入 RAM 子账号 AK/SK，一站式完成测试连接、保存并在全局「订阅额度」与输入栏配额浮层中查看月度 Credits 用量与重置时间；
  - 零外部依赖，完整继承既有 `ctx.credentials` 密钥隔离、单供应商关闭零凭据读取/零网络请求及失败隔离保障；
  - 双层权限错误精准定位 RAM 策略与百炼控制台授权问题，大幅降低排障成本。
- **代价**：
  - Step 2 依赖百炼控制台内部 CLI 网关路径（`zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/*`），若上游控制台信封或路径变更需跟进适配；
  - 临时 Token 仅驻留内存，Host 进程重启后首次查询会多执行一次 `GenerateCLIAccessToken` 换票。

## Related

- [DR: 插件设置内置可扩展「自定义配额查询」与火山方舟套餐接入](./2026-12-20-custom-quota-lookup-and-volcengine.md)
- [DR: 配额错误原因契约](./2026-12-06-quota-error-reason-contract.md)
- [DR: 额度查询拆分为包内可关闭子组件](./2026-12-02-quota-subcomponent.md)
