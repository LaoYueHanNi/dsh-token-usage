# DR: 未收录模型的本地自定义单价补录与云端优先接管

Status: implemented

## Problem

当用户调用尚未被云端 `model-price-table` 收录的新模型或私有部署模型时，现有的「关联现有模型」只适用于该模型恰好与某个已收录模型同价的场景；若无同价模型，用户只能向云端仓库提 Issue 等待合入，在此期间该模型费用始终显示为未定价（¥0）。此前在 [废除手工 pricing.json](2026-09-05-abolish-manual-pricing-json.md) 中移除了无 UI、整模型覆盖云端规则的手工文件机制，但用户仍需要一种**有清晰 UI 入口、绝不覆盖云端官方价与峰谷/档位规则、且云端补齐后可自动交棒并引导清理**的本地临时补价方式。

## Decision

在数据目录新增独立持久化文件 `custom-pricing.json` 与配套服务/路由 `/token-usage/custom-pricing`，作为「关联现有模型」的互补能力：

1. **云端价目表始终优先**：`pricingContextOf` 的解析优先级固定为 **云端自动识别（`automatic`） > 生效的手动别名关联（`manual`） > 本地自定义单价（`custom`）**。
   - 仅当云端自动识别未命中且无生效别名关联时，本地自定义单价才生效（`method: 'custom'`），按录入币种（`CNY` 或 `USD`，`USD` 按当前云端汇率折算为 RMB）生成扁平 `ModelRates` 参与全量与历史重算（仍支持用户配置的 `peakRules`）。
   - 当云端后续收录该模型时，计价**自动切换为云端官方价**，对应自定义单价条目的状态转为 `cloud-available`（附带 `cloudModelId`），并通过统计载荷的 `cloudCoveredCustomPrices` 向上透出。
2. **UI 快捷入口与云端接管清理提示**：
   - 点击未定价标签弹窗后，并列提供「关联现有模型」「补录自定义单价」「增加模型定价」三项操作；「补录自定义单价」直接打开表单（币种 CNY/USD、必填输入/输出单价、选填缓存读/写单价）。
   - 定价表总览弹窗标题栏新增「自定义单价」管理入口，可查看、编辑、移除所有本地条目，并对 `cloud-available` 条目高亮提示。
   - 统计状态条（`PricingStatus`）检测到 `cloudCoveredCustomPrices` 非空时，主动提示「云端价目表已收录 {models} 的官方价（当前已优先使用云端价），是否移除本地自定义覆盖？」，支持一键移除并刷新所有已挂载视图。
   - 统计模型行中处于 `method === 'custom'` 的模型展示本地自定义单价图标，hover 展示单价摘要，点击可直接编辑或移除。
3. **持久化、并发与迁移保护**：
   - `custom-pricing.json` 采用严格 schema `{ version: 1, revision, prices }`，复用 `pricing-associations.ts` 的目录级串行队列、乐观锁 `revision`、`directoryToken`、临时文件 + rename 原子替换，以及 `migrate.ts` 的字节级冲突预检与排他复制保护。
   - 空表且状态正常时不改变既有 `PricingContext.fingerprint` 结构，避免影响未使用该功能的现有缓存。

本条部分取代 [废除手工 pricing.json](2026-09-05-abolish-manual-pricing-json.md) 中「云端缺失时无法本地补价」的限制；无 UI 的遗留 `pricing.json` 仍保持废除不读取，且云端已收录模型的官方价与规则不可被本地自定义单价覆盖。

## Alternatives considered

- **复原 `pricing.json` 并允许覆盖云端模型**：重新引入无意覆盖云端峰谷/阶梯/时间规则的风险，违背「以云端价目表为主」的原则。
- **把自定义单价合并进 `pricing-associations.json`**：会破坏现有 `pricing-associations.json` 的严格 schema 与既有测试/迁移字节契约，且把「名称引用」与「单价数值」两种不同职责耦合在同一文件。
- **存入插件 `cordis.yml` 的 volatile 配置**：未定价标签出现在会话用量页、费用气泡与设置页等多个上下文，无法统一依赖设置表单提交；数据目录文件加专用 HTTP 路由与现有 `pricing-associations` 同构，且随数据目录迁移自然携带。

## Consequences

- 所得：用户在遇到云端尚未收录的模型时可当场补录单价（支持 CNY/USD）并立即得到历史与后续费用统计；云端后续收录官方价时无需手工盯盘即可自动切换官方价，并在界面得到明确清理提示。
- 代价：数据目录多维护一份受迁移字节保护的 `custom-pricing.json` 文件及一条本机路由；自定义单价仅提供基础四项扁平单价，不提供复杂时间规则或上下文阶梯编辑（复杂规则仍应贡献至上游 `model-price-table`）。
