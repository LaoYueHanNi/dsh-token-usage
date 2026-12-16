# DR: 按供应商粒度的独立消费预算与全局预算协同

Status: proposed

## Problem

当前消费预算（`config.budget`）仅支持全局维度的自然日 / 自然月上限、预警阈值（`warnRatio`）与硬熔断（`hardBlock`）。实际使用中，用户常同时混用多种供应商：例如主力走低价官方接口或包月 Coding Plan，同时配置了按量计费的昂贵中转/海外 API（如 OpenRouter、Anthropic API）。

仅有全局预算存在两类明显痛点：

1. **误伤主力路由**：想把 OpenRouter 控制在每日 `$5` 以内，只能把全局上限压低，结果日常 DeepSeek 等路由也被连带拦截。
2. **无法单点控费**：如果为了不影响主力而放开全局上限或关闭硬熔断，昂贵按量供应商又失去防误烧保护。

需求目标是在**完全兼容现有全局预算配置与交互**的前提下，新增**仅按供应商维度**的独立预算能力，实现无缝接入与弹窗内保存即生效体验。

## Proposal

### 1. 配置模型（100% 向下兼容）

保留现有 `config.budget` 的四个顶层字段（`daily`、`monthly`、`warnRatio`、`hardBlock`）作为全局预算，增量扩展一个可选映射 `providers`：

```ts
export interface ProviderBudgetConfig {
  daily?: BudgetAmountByCurrency     // { cny?: number; usd?: number }，0 或缺省表示不限
  monthly?: BudgetAmountByCurrency   // { cny?: number; usd?: number }，0 或缺省表示不限
  warnRatio?: number                 // 可选，缺省继承顶层 budget.warnRatio
  hardBlock?: boolean                // 可选，缺省继承顶层 budget.hardBlock（允许单独强制熔断或仅预警）
}

export interface BudgetConfig {
  daily?: BudgetAmountByCurrency
  monthly?: BudgetAmountByCurrency
  warnRatio?: number
  hardBlock?: boolean
  providers?: Record<string, ProviderBudgetConfig> // key 为供应商路由键
}
```

- 与全局预算一致，CNY / USD 金额独立保存，切换定价区镜像互不覆盖。
- `validateBudgetConfig`、`Config` Schemastery schema 与 `budgetEquals` 同步扩展校验，拒绝非法 key、负数或越界 `warnRatio`；`providers` 为空对象或未配置时行为与现网完全一致，老配置零迁移。

### 2. 最终预算计算与拦截口径

采用 **「实际花费累加，但预算上限不累加」** 的 **全局总闸 AND 单供应商独立上限** 并行约束模型：

- **实际花费口径**：
  - 全局已用 = 当日 / 当月所有**未排除计费**供应商的应付费用之和。
  - 单供应商已用 = 当日 / 当月该供应商路由键自身的应付费用。
  - 位于 `excludedCostProviders` 中的供应商不计入全局应付费用，也不累计供应商账单预算。
- **预算上限口径**：
  - 各供应商独立上限**不会**自动相加变成全局上限；全局上限始终由用户显式配置（也可留空不限，仅管特定供应商）。
  - 允许「各供应商上限之和 > 全局上限」（共享预算池用法：单家各自封顶，总盘子由全局总闸兜底）。
- **同步硬熔断判定（`llm/stream` 热路径零 I/O）**：
  - `BudgetGuard` 后台刷新缓存时，在同一次 `buildSummary` 结果上同步算出全局快照与各已配置供应商的当日 / 当月快照（复用同一份 `byProvider` / 日明细，不增加额外磁盘扫描）。
  - `llm/stream` 拦截钩子直接读取同步可见的 `options.provider`，依次校验：
    1. 当前供应商规则：若配置了有效上限、已超限且有效 `hardBlock === true`（自身显式 `true`，或未显式设置且全局 `hardBlock === true`），抛出 `BUDGET_EXCEEDED`，错误信息明确归因到该供应商名称并提示**可切换其他供应商继续对话**。
    2. 全局规则：若全局配置了有效上限、已超限且全局 `hardBlock === true`，按现有全局超支文案拦截。
  - 定价不可用或缓存未就绪时维持现有 fail-open 策略，且旁路辅助调用与压缩调用继续放行。

### 3. 设置页与看板无缝交互

- **插件设置卡（`TokenUsageCard.tsx`）**：
  - 原有「消费预算」区块的全局日/月上限、预警阈值、「超支后暂停新对话」保持不变。
  - 在区块底部新增一行紧凑摘要与 `管理供应商预算…` 按钮（视觉与交互范式完全对齐紧邻的「排除计费供应商 → 管理供应商…」）：
    - 未配置时展示「未配置」；已配置时展示数量与供应商名摘要。
- **二级管理弹窗（`ProviderBudgetDialog.tsx`）**：
  - **弹窗内点击「保存」即刻写入并生效**（沿用 `card-form.ts` 序列化写入队列模式，类似 `saveExcludedCostProviders`，不与外层表单草稿耦合，避免保存状态混淆）。
  - 列表自动展示当前已知供应商（带友好名），支持手动添加尚未产生记录的路由键；每行提供当前币种的每日上限、每月上限与三态熔断策略（`跟随全局 / 强制熔断 / 仅预警`）。
  - 若某供应商当前在 `excludedCostProviders` 中，行内明确灰标提示「已排除计费，不会累计账单费用」，避免用户配置后误以为预算失效。
  - 接入统一浮层生命周期与顶层 `Escape` 栈，按单次 `Escape` 仅关闭二级弹窗，不穿透底层设置 `<dialog>`。
- **看板 `BudgetBar` 与输入栏 `CostPill`**：
  - 未配置任何供应商预算时，`BudgetBar` 与 `CostPill` 展示 100% 维持现状。
  - 配置了供应商预算后：即使全局上限留空，`BudgetBar` 也会正常展示；全局进度条右侧以紧凑胶囊呈现已配置的供应商预算状态（预警/超支高亮，点击直达设置）。
  - 输入栏 `CostPill` 感知当前会话模型所属供应商，对应供应商达到预警或超支时同步亮起语义微点，并在展开面板底部补充该供应商的当前预算进度。
- **Agent 只读工具（`token_usage_stats`）**：
  - 同步在预算返回结构中透出已配置的供应商预算摘要，保持看板、守卫与工具三端同源口径。

### 4. 分步实施计划

1. **契约与纯计算层**：扩展 `src/wire.ts`（`ProviderBudgetConfig`、`BudgetSnapshot.providers`）与 `src/budget.ts`（校验、单供应商评估、同步配置重算、按供应商归因的 `formatBudgetExceededMessage`）。
2. **守卫与聚合层**：更新 `src/budget-summary.ts` 与 `src/budget-guard.ts`，在单次 `buildSummary` 中合并计算全局与已配置供应商快照；在 `src/index.ts` 的 `llm/stream` 钩子传入 `options.provider` 完成同步双层判定，并接入 `stats-route.ts` 与 `agent-tool.ts`。
3. **设置与展示层**：在 `src/client/card-form.ts` 新增 `saveProviderBudgets` 序列化写入方法；新增 `src/client/ProviderBudgetDialog.tsx` 并接入 `TokenUsageCard.tsx`；扩展 `BudgetBar.tsx`、`CostPill.tsx` 与 `locales.ts` 中英文文案。
4. **测试与兼容验证**：补齐单测（纯计算、累加/不累加边界、熔断继承/覆盖、排除计费交互、弹窗保存与 Escape 隔离），保持 DSH `>=0.2.1-rc.3 || >=0.3.0-rc.1` 双宿主兼容。

## Alternatives considered

- **将各供应商上限自动累加作为全局上限** —— 否决。一旦用户只想限制单个贵价供应商（如 OpenRouter ￥20）而不限制主力 DeepSeek，自动累加会把全局锁死在 ￥20，导致主力路由被误拦；同时也会破坏「多供应商共享总预算池（单家上限之和 > 全局上限）」的常见控费用法。
- **本阶段同时引入按项目（工作区）独立预算** —— 暂缓。项目预算需要在 `llm/stream` 热路径额外维护 `sessionId → project` 同步映射并在弹窗中拆双 Tab，增加状态复杂度；优先交付按供应商维度已能覆盖最核心的多账号/中转控费需求，后续若确有项目控费需求可在 `budget.projects` 上同构平滑扩展。
- **将供应商预算作为外层设置卡草稿，需点击卡片底部「保存」才提交** —— 否决。同卡片下方的「排除计费供应商」弹窗已确立「弹窗内保存即刻生效」的心智，保持一致可避免用户关掉弹窗后忘记再点一次外层保存。

## Acceptance criteria

- 现有仅配置全局预算的用户升级后行为、界面与存储格式 100% 不变。
- 在 `TokenUsageCard` 点击「管理供应商预算…」修改并点击「保存」后，配置立即持久化生效，刷新看板与下次 `llm/stream` 请求即刻按新规则执行。
- 当仅某供应商超限且触发硬熔断时，请求该供应商抛出带供应商名称的 `BUDGET_EXCEEDED`，但立即切换至其他未超限供应商可正常发起对话。
- 当各供应商均未超自身上限、但全部未排除计费供应商合计超过全局上限且全局开启硬熔断时，全局总闸正确拦截。
- 仅配置供应商预算（全局留空）时，`BudgetBar` 正常渲染供应商预算状态；已排除计费的供应商在弹窗内明确提示且不计入全局与供应商账单预算。
- `ProviderBudgetDialog` 遵循顶层 `Escape` 隔离，不穿透关闭宿主设置 `<dialog>`，且不引入 DSH `0.2.1-rc.3` / `0.3.0-rc.1` 兼容退化。

## Risks

- **排除计费与供应商预算的联动心智**：用户可能先给某供应商配了独立预算，后续又在「供应商」列表或「订阅额度」卡片把它切为「不计入费用」。需要在弹窗和 `BudgetBar` 对此类供应商展示温和状态提示，避免用户误判为统计丢失。
- **路由键改名或已删除路由残留**：用户手动填写或历史配置的供应商路由键在宿主删除后可能长期滞留配置中，弹窗需保留这些已配置条目并允许一键清空删除。
- **合并多路由配额卡与单路由键差异**：预算按 `options.provider` 路由键精确匹配，与 `excludedCostProviders` 保持同一键粒度，避免在热路径引入动态网关分组探测开销。
