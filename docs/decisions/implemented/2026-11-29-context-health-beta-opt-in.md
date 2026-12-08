# DR: 上下文体检（单会话与全局分析）作为 Beta 功能默认关闭

Status: implemented

## Problem

[单会话运行时上下文健康监控与三维正交体检模型](../implemented/2026-11-28-session-context-health-model.md) 与 [全局上下文健康汇总、单趟历史扫描与异常会话筛选（Step 2A）](../implemented/2026-11-28-global-context-health-summary.md) 为插件新增了单会话三维健康诊断、压缩 ROI 审计与全宽大屏「上下文体检」跨会话复盘视图。但该套分析模型仍在持续迭代口径与显著性阈值，且单会话计算与全量扫描会在对话结算与历史扫描时产生额外计算和界面信息密度，因此需要先以 Beta 功能形态发布——在未获得用户显式开启前保持默认关闭，确保既有纯粹的 Token 用量与账单体验不受影响。

## Decision

> [!NOTE]
> 本决策中 `contextHealthEnabled` 的配置命名空间与生命周期归属已于 2026-12-07 由 [DR: 上下文体检子组件化、主动压缩协同与全链路透明化观测（Beta）](../implemented/2026-12-07-context-health-subcomponent-and-active-compaction.md) 部分取代：上下文体检与新建的主动压缩统一开关迁至独立子组件 `token-usage-context-health` 命名空间，主插件 `token-usage` 仅保留旧字段校验与只读兼容继承桥；默认关闭与全链路门控语义保持不变。

在保留既有上下文体检数据模型与存储兼容性的前提下，增加单一 Beta 总开关默认关闭并同时门控前后端两个分析入口：

1. **配置契约与默认关闭语义（`src/index.ts`、`src/client/card-form.ts`、`src/client/index.ts`）**：
   - `Config` 新增 `.volatile()` 布尔字段 `contextHealthEnabled`（通过 `validateConfig` 校验布尔类型），仅当解析值严格为 `true` 时视为开启，`undefined` 或 `false` 均视为关闭。
   - 浏览器侧通过 `SyncedConfigLike.contextHealthEnabled`（新壳直投）或 `configForms`（旧壳回退）实时读取该设置，并向 `main` 与 `conversation.view` 槽位注入可订阅的 `ContextHealthFeatureSource` 状态源，使插件配置保存后已挂载视图立即刷新生效，无需重载插件。
2. **插件设置卡片「上下文体检（Beta）」开关（`src/client/TokenUsageCard.tsx`、`src/client/TokenUsageCard.module.css`、`src/client/locales.ts`）**：
   - 在插件设置卡片内新增「上下文体检」复选框，并在标签旁展示 `Beta` 胶囊标注；遵循与「常驻侧边栏」一致的暂存式编辑（切换仅更新 `contextHealthDraft` 并点亮「未保存」徽章、不阻塞定价表同步，点击「保存」显式写入 `true`/`false` 并读回校验）。
3. **Host 计算、扫描与统计路由全链路门控（`src/index.ts`、`src/stats.ts`、`src/stats-route.ts`）**：
   - 当 `contextHealthEnabled` 关闭时：`assistant/message` 与 `compaction/end` 结算跳过 `contextHealthService.onSessionSettled` 计算；开机首扫与手动全量扫描不构建历史体检评估器、不写入 `contextHealthSyncedAt` 印章；`loader/volatile-update` 关闭开关时清理 `contextHealthService` 内存 LRU；`/token-usage/stats` 在 `fields=session` 时跳过 `options.contextHealth` 且不返回 `contextHealth`，在 `scope=whole` 时不构建 `contextHealthOverview` 并剥离 `sessionRows` 上的 `contextHealth` 字段。
   - 关闭开关不物理擦除 `sessions.json` 中已落盘的 `contextHealth` 历史结果，用户重新开启后可立即恢复展示，避免被迫重扫。
4. **Browser 单会话与全局分析视图默认关闭门控（`src/client/UsageView.tsx`、`src/client/UsagePanelPage.tsx`、`src/client/TokenUsageSection.tsx`、`src/client/DashboardCards.tsx`、`src/client/UsageRows.tsx`）**：
   - 组件自身 `contextHealthEnabled` 属性默认严格为 `false`。
   - 关闭时：单会话 `Usage` 页不显示顶栏健康胶囊（`ContextHealthPill`）、实时请求池压缩行 ROI/缺页徽章与请求池下方的 `ContextHealthCard`；主全宽大屏页隐藏顶栏「上下文体检」切换 Tab，并自动收起「会话」卡片中的「仅看异常」开关、「额外损耗」排序项与行内健康徽章；从开启切换为关闭时若正停留在「上下文体检」Tab 或「额外损耗」排序，自动回落至「Token 用量」与按费用排序。

## Alternatives considered

- **仅在前端隐藏「上下文体检」UI，后端保持默认计算与下发**：输在违背“未开启时不生效且不引入额外开销”的原则——关闭 Beta 的用户仍会在每轮对话结算与全量扫描时付出事件投影扫描与落盘成本，且接口仍返回未使用的体检载荷。
- **使用非 volatile 的静态 `cordis.yml` 开关**：输在用户需要手改配置文件并重载插件，无法与「常驻侧边栏」等插件设置卡片内的即时生效体验保持一致。
- **把「单会话上下文体检」与「全局上下文体检」拆成两个独立开关**：输在两套能力共享同一套计算模型、`sessions.json` 标量契约与历史扫描流水线，拆开开关会让用户困惑（例如开启全局却不触发结算/历史评估则全局永远显示未体检），合并为一个「上下文体检（Beta）」总开关语义最清晰。

## Consequences

- **代价**：前后端共增加一个 `.volatile()` 配置字段及全链路条件分支；测试单会话与全局上下文体检功能的用例需显式开启 `contextHealthEnabled`（或在 route 构造里传开关），而默认渲染回归至零上下文注入的纯账单态。
- **所得**：上线期 Beta 功能默认对所有用户静默无感（零计算损耗、零 UI 干扰），有需求的用户可在插件配置页勾选「上下文体检 · Beta」并保存后即时启用单会话与全局完整体验，关闭后即可无损退回纯账单视图。
