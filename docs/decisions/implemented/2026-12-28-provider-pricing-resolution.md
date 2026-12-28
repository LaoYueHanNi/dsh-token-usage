# DR: 支持云端模型级渠道定价解析、自定义路由 URL 归并与定价表渠道展示

Status: implemented

## Problem

上游 `model-price-table`（v170）引入了顶层 `providers` 注册表、模型级 `providers[]` 渠道/订阅定价数组与 `providerOnly` 标志，用于表达无原厂官方统一价的多渠道模型（如 `deepseek-v4.1-flash-fast` 在 Command Code、OpenCode Console、OpenCode Go、Vercel AI Gateway 上单价差 2–4 倍且峰谷规则各异）以及未来官方模型在特定渠道/订阅下的差异定价。

此前 `dsh-token-usage` 的 `createModelResolver` 与 `ratesForModel(name, provider)` 只按模型名解析云端定价（`provider` 仅参与用户自定义峰时覆写），导致三类问题：
1. 无法区分同一模型在不同 `provider`（如 `opencode` vs `opencode-go`）下的独立单价与峰谷窗口；
2. 遇到 `providerOnly: true`（根四维单价为 `0` 仅作老客户端兼容）的模型时，旧代码会误按根 `¥0` 计费、屏蔽手动定价关联/自定义定价，并在内置定价表弹窗里显示为 `¥0`；
3. `pi-ai` 目录尚未收录 Command Code，用户在 DSH 中通常以自定义路由名配接 `*.commandcode.ai`，仅靠路由名字符串无法自动归并到 `commandcode`。

## Decision

1. **云端解析与校验（[pricing.ts](../../../src/pricing.ts) / [model-resolution.ts](../../../src/model-resolution.ts) / [wire.ts](../../../src/wire.ts)）**：
   - `coerceCloudPricing` 解析并严格校验顶层 `providers`（合法键、`label`、`kind`、`url`、无 `/` 与空白且全局 ASCII 折叠唯一的 `aliases`）、模型下 `providers[]`（引用存在、同模型去重、复用全部日历/费率/阶梯/时间规则校验）与 `providerOnly: true` 约束（至少一项渠道、根价全 0、无根规则）。
   - `createModelResolver(models, providers?, runtimeProviderAliases?)` 升级为二维解析 `(rawName, rawProvider?)`：显式 `rawProvider` 先经顶层 `providers` 归一化（必要时回退运行时 URL 归并别名）；模型识别仍优先匹配完整 `rawName`（保 `openrouter/free` 等自带 `/` 模型名不被误拆），仅在剥前缀命中且无显式已注册渠道时提取首段已注册 `providerId`。命中 `model.providers[]` 返回 `status: 'matched'` 与 `providerId`；`providerOnly` 未命中渠道时返回独立状态 `provider-required`（携带 `modelId` 与 `availableProviders`），`ratesForModel` 与 `cloudToTable` 均返回 `undefined`，绝不回退根 `0` 价。
   - `pricingContextOf` 将顶层 `providers`、模型 `providerOnly`/`providers` 及有效 `runtimeProviderAliases` 纳入 `pricingFingerprint`（`algorithm: 6`），使已汇总的历史 rollup 自动重建重算；手动定价关联禁止选 `providerOnly: true` 的无根价模型作目标，且 `provider-required` 不触发 `automatic-takeover` / `cloud-available` 屏蔽。
2. **运行时自定义路由 URL 归并（[provider-pricing-aliases.ts](../../../src/provider-pricing-aliases.ts) / [index.ts](../../../src/index.ts)）**：
   - 复用既有配额适配器的 `isCommandCodeUrl`、`isOpenCodeGoUrl` 并补充 OpenCode Console / Vercel AI Gateway 判定，从宿主 `llm-pi-ai` 设置与可配置提供商目录只读提取 `routeKey → canonicalProviderId`，透传给 `stats-route`、`export-route`、`budget-guard` 与 `TokenUsageCoreHostService`。即使用户为 Command Code 或 OpenCode Go 起了任意自定义路由名，仍可自动命中对应渠道费率。
3. **未定价统计精准判定与模型渠道明细（[stats.ts](../../../src/stats.ts) / [wire.ts](../../../src/wire.ts) / [UsageRows.tsx](../../../src/client/UsageRows.tsx) / [UsageView.tsx](../../../src/client/UsageView.tsx)）**：
   - `attachCosts` 在遍历 `rateRows` 时按真实 `(model, provider)` 计费结果记录 `unpricedModelKeys` 与已计价路由（同时索引原始与规范 `modelKey`，确保正则/前缀归一化变体在全匹配时 `modelResolutions` 均返回 `matched`）；当 `providerOnly` 模型在所有未排除请求中均已按渠道精准计费时，不再因无参 `resolveModel(row.model)` 返回 `provider-required` 而误报入 `unpricedModels`；若存在未匹配渠道的计费行，则准确保留在 `unpricedModels` 中。
   - `CostedModelRow` 新增可选 `byProvider?: ModelProviderUsage[]`（仅在多渠道路由、`providerOnly` 无根价模型或部分渠道未定价时输出）。前端「模型」卡片复用性能视图的 `perfGroup` + `perfSubRow` 视觉模式，主行展示聚合总量/总费用并支持点击打开 `PricingDialog`，不再因平表 `pricing[model]` 缺失将 `providerOnly` 模型费用误渲染为 `—`；缩进子行按渠道展示各自用量、费用与精准的 `未定价` 徽章（仅打在未匹配渠道子行，不掩盖已匹配渠道总价）。
4. **内置定价表弹窗紧凑适配（[PricingOverviewDialog.tsx](../../../src/client/PricingOverviewDialog.tsx) / [PricingDialog.tsx](../../../src/client/PricingDialog.tsx) / [pricing-search.ts](../../../src/client/pricing-search.ts)）**：
   - `/token-usage/pricing` 下发 `providers` 元数据及每个模型的 `providerOnly` / `providers[]`；搜索支持直接输入带渠道前缀全称或渠道名。
   - 概览表中 `providerOnly` 模型展示各渠道当前最低–最高单价与模拟费用区间、紧凑的 `{count} 渠道` 徽章，展开行直接列出各渠道实时单价与模拟费用；详情弹窗 `PricingDialog` 在存在渠道覆盖时提供紧凑的渠道页签切换，`providerOnly` 说明收敛到标题旁 `?` 提示（复用 `HoverHint`）。
   - 同步更新内置离线种子 `assets/pricing.default.json` 至 v170。

## Alternatives considered

- **在 `pricing.ts` 里硬编码 `commandcode/...` 前缀模型而不做二维渠道解析** —— 与上游 `model-price-table` 决策背道而驰，且 DSH 官方直连 `opencode-go` / `opencode` 时模型名不含渠道前缀，根本无法自动命中。
- **在 `dsh-token-usage` 侧把 `providerOnly` 模型未命中渠道时直接回退到最低渠道价** —— 不同渠道价差高达 2–4 倍，帮用户猜别家价格会造成隐蔽错账；返回 `provider-required` 并交由自定义定价/明确告警更诚实安全。
- **本次同步把 `pricing-associations.json` 与 `custom-pricing.json` 持久化格式升级为 `(provider?, model)` 复合键** —— 会牵动设置页 CRUD 表单、revision 兼容和大量现有交互测试；现阶段 `provider-required` 已放开手动关联与自定义定价，复合键持久化作为后续独立迭代更稳妥。

## Consequences

- 代价：`pricingFingerprint` 算法号升至 `6`，升级插件后首次打开统计页会基于原始 JSONL 重建一次 `rollup.json`；`PricingOverviewPayload` 增加可选 `providers` 字典与模型级 `providers[]`。
- 换来：DSH 官方内置 `opencode`、`opencode-go`、`vercel-ai-gateway` 直连、自定义命名但指向 Command Code / OpenCode Go URL 的路由，以及带渠道前缀的路由名（如 `commandcode/deepseek/deepseek-v4.1-flash-fast`）全部自动精准按渠道与峰谷规则计费；离线种子与内置定价表弹窗同步准确呈现渠道价格区间与明细切换。
