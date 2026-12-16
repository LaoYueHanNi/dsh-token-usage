# DR: 按供应商粒度的独立消费预算与全局预算协同

Status: implemented

## Problem

消费预算（`config.budget`）此前仅支持全局维度的自然日 / 自然月上限、预警阈值（`warnRatio`）与硬熔断（`hardBlock`）。同时混用低价官方接口与按量计费的昂贵中转/海外 API（如 OpenRouter、Anthropic API）时，仅靠全局预算会产生两类痛点：压低全局上限会误伤主力路由，放开全局上限或关闭熔断又会使昂贵按量供应商失去防误烧保护。

需求目标是在完全兼容现有全局预算配置与交互的前提下，新增按供应商粒度的独立消费预算能力，杜绝单家上限超过全局上限的自相矛盾配置，并支持弹窗内保存即刻生效。

## Decision

1. **配置模型与同周期上限约束（100% 向下兼容）**
   - 在 `BudgetConfig` 中增量扩展可选映射 `providers?: Record<string, ProviderBudgetConfig>`，每个条目支持 `daily`、`monthly`（CNY / USD 独立保存）、`warnRatio`（缺省继承全局）与 `hardBlock`（三态：跟随全局 / `true` 强制熔断 / `false` 仅预警）。
   - **同周期单家上限约束（严格禁止自相矛盾）**：当全局配置了某币种的日上限时，任一供应商同币种的日上限严格要求 `<= 全局日上限`（月上限同理；全局留空或 `0` 时不限子项）。跨周期不互限，多家供应商上限之和仍允许大于全局上限（共享总池）。`validateBudgetConfig`、`findProviderBudgetExceedances`、`CardForm` 外层表单与 `ProviderBudgetDialog` 均执行同一校验规则，违规配置拒绝保存或加载。

2. **全局总闸 AND 单供应商独立上限（热路径零 I/O）**
   - 实际花费累加、上限不累加：全局已用为当日/当月所有未排除计费供应商的应付费用之和；单供应商已用为该路由键自身的应付费用；位于 `excludedCostProviders` 中的供应商不计入全局应付费用，也不累计自身账单预算。
   - `BudgetGuard` 在单次 `buildSummary` 后台刷新中合并计算全局与各已配置供应商的日/月快照，并缓存 `providerNames`；`llm/stream` 同步钩子通过 `options.provider` 依次检查当前供应商规则（拦截时明确归因供应商名称并提示可切换其他供应商继续对话）与全局规则。

3. **设置页、看板与输入栏联动**
   - `TokenUsageCard` 消费预算区块底部新增供应商预算摘要与「管理供应商预算…」入口，弹窗 `ProviderBudgetDialog` 通过共享写入队列 `saveProviderBudgets` 立即持久化并生效，外层清空全局上限时保留已有 `providers`；原生 `<dialog>` 阻止 `Escape` 向底层设置弹窗穿透。
   - `BudgetBar` 支持仅配置供应商预算（全局留空）时正常渲染，并在全局进度条右侧展示供应商胶囊；`stats-route` 在 `fields=chip` 载荷中按需附带 `activeProvider`，使 `CostPill` 折叠态与展开面板同步联动当前会话所属供应商预算状态；`token_usage_stats` Agent 工具同步透出 `budget.providers`。

## Alternatives considered

- **允许单个供应商上限高于全局上限，或将各供应商上限自动累加作为全局上限** —— 否决。单家上限高于全局时在达到单家上限前必然先触发全局总闸，属于自相矛盾的死规则；自动累加则会在只想限制单家贵价路由时锁死主力路由，也破坏了「共享总预算池」用法。
- **本阶段同时引入按项目（工作区）独立预算** —— 暂缓。项目预算需要在 `llm/stream` 热路径维护 `sessionId → project` 同步映射并增加双 Tab 弹窗复杂度，优先交付按供应商维度已覆盖核心控费需求。
- **将供应商预算作为外层设置卡草稿，需点击卡片底部「保存」才提交** —— 否决。与紧邻的「排除计费供应商」弹窗保持一致，采用弹窗内保存即刻生效心智。

## Consequences

- 代价：配置校验、表单状态与预算评估需同时维护全局与供应商两层快照；`BudgetGuard` 在刷新缓存时需按需额外在内存中切片一次当日汇总并读取 `providerNames`。
- 换来：用户可针对任意供应商精确设限、单独强制熔断或仅预警，且设置阶段即杜绝「单家高于全局」的矛盾配置；未配置 `providers` 的老用户存储格式、界面与运行行为保持 100% 不变。
