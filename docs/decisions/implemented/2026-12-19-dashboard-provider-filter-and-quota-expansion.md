# DR: 扩容内置配额适配器（19 家）与大屏供应商筛选

Status: implemented

## Problem

在 DSH 多供应商与中转站使用场景中，用户常同时配置国内按量模型平台（Moonshot Kimi、智谱 GLM 按量、小米 MiMo、阶跃星辰 StepFun）及主流中转网关（New API / One API / VoAPI、Sub2API）。此前存在两方面缺口：
1. 内置配额注册表仅覆盖 13 家厂商，且无法直接查询上述 6 类常见端点的余额/限额窗口；同时，随着 B2 收紧 Magpie 探测安全红线，扩容中转站配额适配器时必须杜绝向未知第三方公网端点盲发推理 `apiKey` 的安全隐患。
2. 用量分析大屏顶部仅支持按「日期 / 项目 / 模型」筛选，无法按单一供应商把 KPI、趋势图、五维度表、CSV 导出与账单分享图整体收敛；当时间区间跨度较大时，「会话 / 模型 / 项目」长列表也缺少本地快速过滤能力。

## Decision

1. **内置配额注册表扩容至 19 家（不提供手动路由绑定 UI）**：
   - 在 [src/quota/registry.ts](../../../src/quota/registry.ts) 中新增 6 个只读 `GET` 适配器并复用宿主已配置的推理 `apiKey` 与 [src/quota/http.ts](../../../src/quota/http.ts) 14 类标准 `QuotaErrorReason`（错误消息统一对 `apiKey` 脱敏）：
     - [moonshot-balance.ts](../../../src/quota/adapters/moonshot-balance.ts)：Moonshot Kimi 国内/国际按量余额（`api.moonshot.cn` / `api.moonshot.ai`）；
     - [zhipu-balance.ts](../../../src/quota/adapters/zhipu-balance.ts)：智谱 GLM 国内/国际按量余额（`open.bigmodel.cn` / `api.z.ai`），权限不足明确报错而非误报 `0`；
     - [mimo.ts](../../../src/quota/adapters/mimo.ts)：小米 MiMo，严格按 `tp-` 前缀或 `token-plan` 路由/域名分流至 Token Plan 套餐接口与普通按量余额接口；
     - [stepfun.ts](../../../src/quota/adapters/stepfun.ts)：阶跃星辰 StepFun 按量余额；
     - [sub2api.ts](../../../src/quota/adapters/sub2api.ts)：Sub2API 中转站三态额度/订阅/钱包余额解析；
     - [new-api.ts](../../../src/quota/adapters/new-api.ts)：New API / One API / VoAPI 令牌额度（`500,000 quota = $1`，`unlimited_quota` 明确以 `other` 窗口标注不限额与已用金额，不伪造剩余余额）。
2. **注册表优先级与中转站安全边界**：
   - 套餐/Coding Plan 类适配器（`kimiAdapter`、`zhipuAdapter`）严格排在同域名按量余额类适配器之前，确保 `kimi-coding`、`zai-coding-cn` 等套餐路由永不被按量适配器抢占。
   - `sub2api` 与 `new-api` 严守 [Magpie 探测安全约束](./2026-10-25-magpie-quota-adapter.md)：仅在路由键显式包含对应标识（`sub2api`、`newapi`/`new-api`/`oneapi`/`one-api`/`voapi`）时命中，绝不对任意未知公网云端域名或普通 `openai`/`anthropic`/`my-proxy` 路由外发推理密钥。
   - 暂不引入自定义路由手动绑定 UI 或自定义配额端点表单（延续 [自定义配额端点提案](../proposed/2026-12-05-custom-quota-endpoints.md) 的克制边界，保持配置面零膨胀）。

3. **大屏顶部「供应商」筛选全链路联动与长列表行内快速搜索**：
   - 在 [src/wire.ts](../../../src/wire.ts) 定义共享哨兵 `MISSING_PROVIDER_KEY = '__missing__'` 与 `AvailableProviderOption`，并在 [src/stats.ts](../../../src/stats.ts)、[src/stats-query.ts](../../../src/stats-query.ts)、[src/stats-route.ts](../../../src/stats-route.ts)、[src/export-route.ts](../../../src/export-route.ts) 与 [src/bill-share-route.ts](../../../src/bill-share-route.ts) 统一支持 `provider` 参数过滤；无 `provider` 筛选时完整保留既有 rollup 快路径，启用 `provider` 筛选时从缓存记录精准过滤，并在施加 `provider` 过滤前按用量降序产出 `availableProviders`，保证用户选中某供应商后下拉候选列表不坍缩。
   - 在 [src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx) 顶部筛选栏新增瞬时「供应商」下拉（同 `project` / `model`，不污染持久化偏好 `ui-prefs.ts`），全看板联动透传给趋势图、五维度表、`ExportMenu` 与 `BillShareModal`；同时在 [src/client/UsageRows.tsx](../../../src/client/UsageRows.tsx) 的供应商行提供 `Ctrl/⌘+点击` 与行尾「筛选 / 已筛选」一键过滤按钮。
   - 在「会话 / 模型 / 项目」维度表顶部增加零后端请求的客户端行内搜索框，严格仅当条目数 `>= 6` 或有输入时显现，保持短列表零视觉噪音。

## Alternatives considered

- **通过探测响应指纹自动识别所有中转站（New API / Sub2API）** —— 否决。中转站域名完全由用户自建，向未知第三方域名盲发带 `Authorization` 的探测请求会直接泄漏真实推理密钥，且会为无关云端供应商引入额外超时延迟；要求路由键显式命名既零配置表单又守住密钥安全红线。
- **在插件设置卡开放“路由 → 适配器”手动映射表 UI** —— 否决。绝大多数内置厂商已可通过路由键或官方域名自动识别，引入复杂绑定表会增加普通用户认知与维护成本；中转站用户只需在路由键中包含 `new-api` / `one-api` / `sub2api` 即可开箱即用。
- **为 `unlimited_quota` 的 New API 令牌伪造 `0%` 或固定上限额度** —— 否决。伪造数值会误导用户以为存在剩余额度上限；直接以 `other` 窗口展示不限额状态及已用金额更诚实。

- **把「供应商」筛选持久化到 `ui-prefs.ts`** —— 否决。供应商筛选与「项目 / 模型」同属单次分析的瞬时视角，持久化会导致下次打开大屏误以为总用量缺失。
- **通过后端接口实现会话/模型/项目模糊搜索** —— 否决。当前大屏已一次性返回目标区间内的维度列表，客户端即时匹配延迟为零且不增加后端查询负担。

## Consequences

- 代价：中转站路由键若完全不含 `newapi`/`oneapi`/`voapi`/`sub2api` 关键字时不会自动匹配；新增 6 个适配器需随上游接口字段演进持续维护单测桩；启用 `provider` 筛选时走缓存记录精准过滤（与 `project` 筛选一致），略重于无筛选的 rollup 快路径。
- 换来：内置配额覆盖面由 13 家扩展至 19 家，覆盖主流国产按量平台与自建中转站；Coding Plan 优先与密钥零外发红线由 145 项配额用例长期守卫；用户可在大屏顶部或供应商行一键将全看板、CSV 导出与账单分享图按供应商精准收敛，并在长列表中零延迟检索会话、模型或项目。
