# DR: 全局上下文健康汇总、单趟历史扫描与异常会话筛选（Step 2A）

Status: implemented

## Problem

[单会话运行时上下文健康监控与三维正交体检模型](../implemented/2026-11-28-session-context-health-model.md)（Step 1）落地后，开发者已经能在单个会话的 `Usage` 页看到三维体检与额外损耗拆解，但在全局「Token 用量」双视图（左侧全宽大屏与 `Settings → Token Usage`）中仍然无法回答三个跨会话问题：
1. 当前筛选时间范围与模型下，所有会话中到底有哪些处于「偏重」或「建议清理」状态，累计产生了多少额外损耗？
2. 如何在不引入独立后台扫描器、不强制升级开机全量重扫历史日志的前提下，让历史会话逐步或按需具备全局健康数据？
3. 在未定价模型、CNY/USD 多币种并存以及新旧版本升级过渡期，如何保证全局汇总既不把未定价异常会话归零吞掉，也不发生跨币种金额混加？

## Decision

> [!NOTE]
> 本决策中的全局视图默认暴露与自动接入扫描策略已于 2026-11-29 由 [DR: 上下文体检（单会话与全局分析）作为 Beta 功能默认关闭](../implemented/2026-11-29-context-health-beta-opt-in.md) 部分取代：全局「上下文体检」Tab、异常筛选排序与历史扫描中的上下文评估均由设置项「上下文体检（Beta）」控制，默认关闭，开启后生效。

在严格复用 Step 1 三维体检算法与大白话语义的基础上，将上下文健康汇总以只读方式接入全局双视图与既有历史扫描管线：

1. **向后兼容的轻量标量契约（`src/wire.ts`、`src/context-health.ts`、`src/rollup.ts`、`src/session-meta.ts`）**：
   - 在 Step 1 原 6 标量 `ContextHealthRollupSummary` 基础上向后兼容扩展可选轻标量（`version: 1`、`scannedAt`、`triggerReason`、`currency`、`pricingReliable`、`cacheWasteCost`、`failedRetryCost`、`contextWindow`、`activeContextTokens`、`oldToolRatio`、`latestCompactionPageFaults`、`modelSwitchCount` 与最多 16 段的 `modelTrail` 模型路由分段），白名单校验器 `coerceContextHealthRollupSummary` 同步接受旧版 6 标量与新版标量，物理丢弃一切未知键与工具正文/文件路径数组。
   - 以 `sessions.json`（`SessionMetaStore`）作为全局汇总主真源，读时兼容回退 `rollup.json` 的 `contextHealthBySession`；保持 `ROLLUP_AGGREGATE_FORMAT = 4` 不变，且不新增开机自动全扫标记，老用户升级后零开机全量扫描，未体检历史会话诚实标记为「未体检」。
2. **双入口落盘与单趟历史扫描接入（`src/context-health-service.ts`、`src/sync.ts`、`src/index.ts`）**：
   - 实时入口：保留 `assistant/message` 与 `compaction/end` 结算写入，并在用户打开单会话 `Usage` 页（`getSnapshot`）时对尚未落盘新版标量的主会话触发一次非阻塞异步补写。
   - 历史入口：抽出纯内存方法 `ContextHealthService.evaluateHistoricalSession`（零磁盘 I/O、不污染 50 槽实时 LRU），接入 `syncHistory` 既有单趟会话遍历（跳过 `origin === 'subagent'` 的子代理，单个会话异常捕获跳过不中断扫描），随同一批 `SessionMetaStore.upsertMany` 落盘；定价表在整趟扫描开始前只读一次。离线评估优先读取 `request/context` 事件的真实 `contextWindow` 与按会话 Preset/Host 多级解析的生效 `compaction` 策略（[跨 Preset 隔离域策略解析](../implemented/2026-12-01-preset-scoped-compaction-policy-resolution.md)），并在缺少真实窗口而回退 `128K` 时按比例约束默认 headroom，避免将普通长会话误判为超压缩线异常；同时记录主请求序列中的中途切模型次数 `modelSwitchCount` 与连续段轨迹 `modelTrail`。
3. **截断前全局聚合、项目过滤与严格多币种隔离（`src/stats.ts`、`src/stats-route.ts`）**：
   - 服务端 `/token-usage/stats` 新增会话级 `?project=` 过滤参数（复用 `belongedCwdOf` / `dirTailOf` 并将子代理归属到根会话项目），供「Token 用量」与「上下文体检」两视图共用。
   - 在 `scope: 'whole'` 响应中，基于 `SESSION_ROW_LIMIT` 截断前的全量根会话 `allSessionRows` 计算 `GlobalContextHealthOverview`，并把每条根会话按定价表规范解析的 `modelSummary`（附带 `rawModelSummary` / `modelTrail` 供客户端 hover 溯源）与 `contextHealth` 挂到行数据上；异常复盘列表上限放宽至 500 条（前端每页分页展示 10 条）以保证客户端按原因与严重度筛选不漏项。
   - 金额统计严格按 `'CNY' | 'USD'` 分桶，严禁跨币种直接相加；未定价异常会话不记为 0 元，而是计入 `unpricedAbnormalCount` 并保留在 `abnormalSessions` 中按严重度与旧输出占比排序。
4. **全宽页顶栏平级双视图与设置页纯粹化（`src/client/GlobalContextHealthPanel.tsx`、`src/client/UsageRows.tsx`、`src/client/DashboardCards.tsx`、`src/client/TokenUsageSection.tsx`、`src/client/UsagePanelPage.tsx`、`src/client/index.ts`）**：
   - 顶部 8 张概览卡（`OverviewBoard.tsx`）零改动；`Settings → Token Usage` 弹窗保持纯粹的 5 Tab 轻量账单视图（不展示上下文 Tab，也不在设置弹窗会话列表中加入异常徽章或上下文筛选），避免与设置左侧「Token 用量」入口层级套娃。
   - 左侧独立全宽页（`UsagePanelPage`，`variant="page"`，侧边栏常驻行与「更多」菜单入口命名为「用量分析 / Usage Analytics」）顶部标题行升级为平级切换 **`Token 用量` | `上下文体检`**，共用数据目录、时间范围与「项目」筛选：
     - `Token 用量` 保持原 8 卡 + 趋势图 + 5 张明细看板卡不拉长，保留「模型」筛选；「会话」卡片原地新增「仅看异常」开关与「额外损耗」排序（严格四档保序：已定价损耗降序 → 未定价异常按严重度与旧输出占比降序 → 已体检健康 → 未体检沉底），异常/预警行展示紧凑状态徽章，健康与未体检行保持安静留白。
     - `上下文体检` 为全宽专属复盘页：因上下文是会话级整体状态（会话中途可能切换多个模型，且切模型本身就是导致缓存失效的关键上下文信号），切换至该视图时隐藏「模型」筛选且请求不带 `model` 参数，改为提供专属「问题原因」筛选（含旧工具残留、接近压缩线、缓存复用偏低、满载且缓存失稳、压缩偏早重读、中途切模型）与复盘排序（额外损耗 / 压缩线 / 旧输出 / 最近活跃）；采用中性体检分级「健康 / 预警 / 异常」（单会话 `Usage` 页实时行动口径亦收口为纯状态「健康 / 偏重 / 负担过重」）；异常复盘行采用紧凑 2 行结构，标题保留纯文本（仅右侧「查看 ↗」按钮跳转），原因与「切模型 N 次」以短 Tag 按钮紧跟标题后展示并支持点击直接联动筛选，第 2 行模型区仅展示命中定价表后的最新模型 ID（存在切换时呈 `<最新模型> +x` 可点击按钮，悬停可看源模型，点击弹出完整切换时间线弹窗展示第几轮切入与各段源模型），列表按每页 10 条分页展示（切换筛选或排序重置第 1 页）；当 `unscannedSessions > 0` 时，若尚未完成过历史上下文扫描（`state.json` 缺少 `contextHealthSyncedAt`）或存在活跃时间晚于 `contextHealthSyncedAt` 的未体检会话（例如关闭 Beta 期间新产生的会话），展示黄色「前往设置扫描 ↗」引导条（通过宿主 `pluginNavigation.openBundle` 直达插件配置卡片）；扫完之后仅余下早于等于 `contextHealthSyncedAt` 的因原始日志已删除或格式损坏而永久无法读取的历史账本会话时，改为灰色中性说明且不再反复催促扫描，全部体检后自动隐藏。

## Alternatives considered

- **在顶部 8 张概览卡中新增「额外损耗」卡片或角标胶囊**：输在破坏首屏账单信息密度且在未全量体检或混合币种场景下容易让用户误把“部分已体检会话的额外损耗”当作“全部账单总费用”的可减项。
- **在全宽大屏底部追加第 6 张跨栏上下文卡并在 Settings 弹窗加入第 6 个「上下文」Tab**：输在全宽大屏上用户需要滚动多屏才能看到上下文体检，而 Settings 弹窗窄空间下同时塞入第 6 Tab 与额外筛选控件容易造成层级套娃与工具栏拥挤；改为全宽大屏顶栏平级双视图切换，同时让 Settings 弹窗彻底保持纯账单视图。
- **升级插件后通过递增 `ROLLUP_AGGREGATE_FORMAT` 或新增开机 marker 强制后台全量重扫历史会话**：输在冷启动 I/O 与 CPU 抖动不可控（重度用户可能拥有数百个长会话日志），且违背用户对历史扫描应由显式操作触发的预期；改为诚实展示「未体检」并在「上下文体检」视图提供直达扫描引导条。
- **单独构建面向全局看板的后台上下文扫描器或独立索引文件**：输在重复读取会话日志与引入双份元数据同步难题；直接复用 `syncHistory` 单趟遍历与 `sessions.json` 内存 mtime 缓存实现零额外 I/O。
- **在全局汇总中按固定汇率将 CNY 与 USD 额外损耗折算为单一总和**：输在历史记录写入时的汇率与当前查询汇率可能不一致，且多地区切换后容易产生不可追溯的汇差；按币种独立分桶展示更诚实透明。

## Consequences

- **所得**：全局双视图与单会话 `Usage` 页保持统一的三维体检与大白话口径，用户可一键识别并跳转最值得清理的异常会话；升级平滑零强制重扫；旧版 6 标量记录、未定价模型与多币种数据均安全兼容；严禁持久化工具正文的红线在读写两端得到白名单强制保障。
- **代价**：`sessions.json` 中每个已体检主会话多存约 10 个轻量标量字段；历史会话在老用户未手动执行「开始扫描」且未逐一打开前会持续记为「未体检」；旧版 6 标量记录在未重扫前缺少 `currency` 与 `oldToolRatio`，聚合时按当前展示币种与维度兜底推断，待再次扫描或打开单会话页后自动补全为 `version: 1`。
