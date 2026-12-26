# DR: 插件设置内置可扩展「自定义配额查询」与火山方舟套餐接入

Status: implemented

## Problem

既有 `token-usage-quota` 适配器体系均假设目标供应商可使用模型推理 `apiKey`（或宿主账号授权）直接向固定端点发起查询，并通过 `baseURL` 或路由键自动匹配。然而以火山方舟 Coding Plan（`GetCodingPlanUsage`）及 Agent Plan（`GetAFPUsage`）为代表的云控面订阅套餐存在三重结构性差异：

1. **凭据分离与签名要求**：模型推理使用的 `ARK_API_KEY`（数据面）无法访问控制面配额接口，必须使用独立的火山引擎 IAM AK/SK 并执行 Volcengine V4 HMAC-SHA256 签名；
2. **自定义路由匹配歧义与多账号需求**：用户在 DSH 模型配置中可能为同类供应商使用任意自定义路由键或中转地址，甚至同时配置多个火山账号；
3. **独立隔离与即时调试诉求**：用户需要能够单独关闭某一供应商的配额查询（关闭后不再读取凭据或发起请求，且保留本地 Token 统计），并希望在填写自定义凭据与参数时当场测试连通性，而非保存后切到用量页盲猜排错。

同时，所有扩展配置应收敛在「本插件设置」中完成，不能要求用户修改模型设置页，也不能将敏感密钥明文写入插件 settings 或回传至浏览器。

## Decision

在 `token-usage-quota` 子组件与 `TokenUsageCard` 插件设置中建立面向未来扩展的「自定义配额查询（Custom quota lookup）」体系，并首批内置火山方舟 Coding Plan 与 Agent Plan 两个模板：

1. **声明式模板注册表与零依赖 V4 签名**：
   - 新增 [src/quota/volcengine-sigv4.ts](../../../src/quota/volcengine-sigv4.ts)，仅使用 Node 内置 `node:crypto` 实现 Volcengine OpenAPI V4 HMAC-SHA256 签名（`open.volcengineapi.com`、`Version=2024-01-01`、`Service=ark`，裸 SK 派生 `kDate`，不加 `AWS4` 前缀）。
   - 新增 [src/quota/custom-templates.ts](../../../src/quota/custom-templates.ts)，以声明式描述符（`paramFields` / `secretFields`）注册 `volcengine-coding-plan`（`GetCodingPlanUsage`）与 `volcengine-agent-plan`（`GetAFPUsage`），将上游响应归一化为现有 `QuotaWindow[]`（5 小时 / 每周 / 每月窗口及重置时间），并按 `baseUrl`（`/api/coding/`、`/api/plan/`）提供智能预选与默认 `region` 提取。
2. **非敏感规则与敏感密钥分层存储**：
   - 非敏感规则 `customQuotas: Record<provider, { template, enabled, params }>` 声明为 `token-usage-quota` 的 `.volatile()` 配置字段，并注册 `settings.configure({ auto: false })` 避免宿主生成重复的裸表单；修改通过 `settings.mutate` 热提交并即时刷新配额缓存。
   - 敏感密钥（AK/SK）经 [src/quota/custom-store.ts](../../../src/quota/custom-store.ts) 专属写入 DSH 官方 `ctx.credentials` Record 槽位（`token-usage-quota/custom-<sha256(provider)>`，`GrantRecord`），前端仅获知每字段的布尔 `secretsConfigured` 状态，永不回显明文；若旧版宿主不支持 `modifyRecord`/`deleteRecord`，拒绝写入新密钥，绝不降级明文落盘。
   - 关闭单条规则的 `enabled` 开关时保留已存密钥便于重开，但 `QuotaService` 在 `snapshot` 与 `snapshotAll` 中立刻短路，既不读取 `credentials` 也不发起任何网络请求；删除规则时先调用 `ctx.credentials.deleteRecord` 彻底清除对应密钥。
3. **受宿主准入保护的配置与实时测试路由**：
   - 新增 `/token-usage/quota/custom`（`GET` / `PUT` / `DELETE`）与 `/token-usage/quota/custom/test`（`POST`），与既有配额路由一致挂载在 `ctx.inject(['webServer', 'connection'])` 之上，强制经过 `connection.admit` + 同源栅栏 + `cache-control: no-store` 与请求体上限校验；子组件关闭时返回 `disabled` 且跳过一切宿主凭据与服务注入。
   - `GET /token-usage/quota/custom` 仅返回当前在 DSH 模型配置中生效且对自定义配额有意义的 provider（基于 `llm.listProviders()` 的 `id` 与目录元数据且以 `skipSecret: true` 仅读 `displayName`/`baseUrl`/`defaultBaseURL`，不读取账单历史也不触碰推理密钥）：始终放行用户独立声明的自定义路由（`declared: true`），对 DSH 内置目录供应商（`declared !== true`）仅放行已注册模板显式适配的路由（及已有保存规则的路由），避免将未适配的内置供应商（如其他厂商内置 Token Plan 或官方目录路由）暴露在下拉列表中造成噪音。
   - `POST /token-usage/quota/custom/test` 支持在保存前直接测试表单草稿（留空字段自动回退读取已存密钥），仅在 Host 内存签名试调，不落盘、不污染查询缓存。
4. **插件设置内聚 UI**：
   - 在 [src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 新增「自定义配额查询」摘要区块，打开 [src/client/CustomQuotaDialog.tsx](../../../src/client/CustomQuotaDialog.tsx)（统一双栏布局：左栏已配规则 + 生效供应商选择器，右栏启用开关 + 模板下拉 + 动态参数/只写密码框 + 即时测试连接与结果预览 + 保存/删除规则）。

## Alternatives considered

- **把 AK/SK 环境变量名放进裸 `schemastery` 配置、让用户去外部改环境变量**：需要用户自行在宿主环境或模型配置外折腾环境变量，且不支持多账号按 provider 精细绑定，无法在插件设置内一站式完成配置与联调测试。
- **按厂商全局配置一套 AK/SK 而非按 Provider 绑定模板**：当用户配置多个火山方舟账号或使用自定义中转域名时无法区分归属，也难以平滑扩展到其他需要定制查询参数的供应商。
- **自研本地密钥加密文件**：既重复造轮子又引入密钥派生与跨平台文件权限维护面；直接复用 DSH 官方 `ctx.credentials` Record 槽位即可继承宿主统一的安全边界。
- **从账单日志历史枚举可选供应商**：用户刚在 DSH 模型设置中配好火山方舟、尚未产生账单记录时无法在列表里找到该供应商；只读当前在 DSH 模型配置中生效的 provider 更准确且无历史噪音（也不提供易误填的手动路由键输入框）。

## Consequences

- **所得**：
  - 火山方舟 Coding Plan 与 Agent Plan 均可在全局「订阅额度」页与会话输入栏配额浮层中展示 5 小时 / 每周 / 每月窗口与重置时间；
  - 沉淀了一套可复用的声明式模板与 `ctx.credentials` Record 安全存储基础设施，后续接入其他控制面或独立令牌供应商只需注册新模板；
  - 严格维持既有安全与子组件隔离边界：浏览器永不接触明文密钥，关闭单供应商或关闭 `token-usage-quota` 子组件时零凭据读取、零出站请求，查询失败完全不影响本地 Token 统计与其他 provider。
- **代价**：
  - `token-usage-quota` 子组件路由从 2 条增至 4 条（全部受 `connection.admit` 保护，需同步覆盖在 [tests/route-admission.spec.ts](../../../tests/route-admission.spec.ts) 中）；
  - 依赖宿主 `ctx.credentials` 的 `modifyRecord`/`deleteRecord` 能力写入新密钥，极旧版宿主下需提示不支持写入而无法通过 UI 录入 AK/SK。

## Related

- [DR: 阿里云百炼 / 千问 Token Plan（个人版）自定义配额模板与零依赖 ACS3 签名](./2026-12-26-aliyun-bailian-token-plan-quota.md)
- [DR: 额度查询拆分为包内可关闭子组件](./2026-12-02-quota-subcomponent.md)
- [DR: 路由接入宿主准入校验](./2026-12-04-route-host-admission.md)
- [DR: 自定义中转站余额端点暂存于功能分支，是否启用待定](../proposed/2026-12-05-custom-quota-endpoints.md)
