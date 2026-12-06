# DR: 全宽大屏「使用习惯」洞察卡片的挂载位置、统计口径与噪声过滤边界

Status: implemented

## Problem

全宽大屏与设置统计页此前聚焦于总量汇总、趋势曲线与按项目/会话/模型/供应商/运行开销五维度账单明细，缺少帮助用户复盘自身工作节奏与使用特征的时间行为画像（连续活跃天数、黄金编码时段、24 小时本地活跃分布、峰谷请求拆解、工作日/周末习惯及主力模型与子代理协作比例）。

在设计并落地「使用习惯（Activity Insights）」能力时，需要同时解决四个架构与口径边界问题：

1. **展示位置与视图定位**：全宽大屏（`variant="page"`）在双列卡片网格末行右侧存在与「运行开销」并列的天然空槽位，而「设置 → Token 用量」（`variant="panel"`，宿主 800×800 弹窗）空间紧凑且定位于纯五页签账单视图。若强行向设置弹窗塞入第 6 个页签或额外卡片，会挤压分段工具栏并引入非账单噪声。
2. **轻量轮询零负载**：输入栏费用药丸（`fields=chip`）与单会话「用量」页签（`fields=session`）承担高频甚至 500ms 级的流式轮询；向所有 `/token-usage/stats` 响应无条件附带整站 24 小时分桶与全局连续天数会平白放大轻量轮询载荷。
3. **全局连续天数 vs 筛选态局部分布的口径分离**：用户常以 `1d` / `7d` 快捷区间或按单个项目/模型浏览大屏。若连续活跃天数跟随顶部筛选，在 `1d` 默认视角下会被截断成 `1 天`；若仅在今日有请求时才计入当前连续天数，则用户次日清晨尚未发起首轮对话时会看到连续天数突然归零。
4. **噪声过滤与子代理血统精确判定**：后台系统旁路调用（`aux`，如标题生成、自动审查）、`web` 工具调用记录及失败尝试不代表用户主动编码时段；同时，用户手动分叉的普通会话 fork（即使保留了历史 `parentSession`）也不应被误统计为子代理协作请求。

## Decision

1. **双入口布局边界（[src/client/DashboardCards.tsx](../../../src/client/DashboardCards.tsx)、[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx)、[src/client/ActivityInsightsCard.tsx](../../../src/client/ActivityInsightsCard.tsx)）**：
   - 仅在全宽大屏（`TokenUsageSection` 的 `variant="page"`）通过 `DashboardCards` 在 `.grid2` 末行右侧与「运行开销」并列渲染「使用习惯」（`activity.title`）卡片（窄于 `960px` 时随网格自动折为单列，且在旧宿主载荷未提供 `activity` 字段时静默省略，保持向后兼容）。
   - 「设置 → Token 用量」（`variant="panel"`）保持纯五页签账单（**按项目 / 按模型 / 按会话 / 按供应商 / 运行开销**），不增设第 6 个页签，也不渲染习惯洞察卡片。
   - `ActivityInsightsCard` 内部分为三段：顶部 3 格摘要条（带「全局」徽标的**连续活跃**、**黄金时段**、优先展示**错峰闲时**并在无峰谷规则时回退为**工作日占比**）、中部 **24h 活跃分布**微柱图（含工作日**峰时窗口**背景带与悬停/键盘聚焦详情 Tooltip）以及底部**工作日/周末**占比条与**主力模型 + 子代理协作**特征行。
2. **仅整站路由下发（[src/wire.ts](../../../src/wire.ts)、[src/stats-route.ts](../../../src/stats-route.ts)）**：
   - `wire.ts` 定义 `ActivityHourBucket` 与 `ActivityInsights`，仅在 `StatsPayload` 的 `whole` 分支及 `UsageSummary` 中声明可选字段 `activity?: ActivityInsights`。
   - `createStatsRoute` 仅在整站请求（`scoped === undefined`，对应 `scope: 'whole'`）调用 `computeActivityInsights` 并附带 `activity`；所有 `fields=chip` 与 `fields=session` 查询均走 `slimSessionPayload`，完全不计算也不下发该字段，保持轻量轮询零额外开销。
3. **口径分离与 `streak` 算法（[src/activity-insights.ts](../../../src/activity-insights.ts)）**：
   - **筛选联动维度**：`hours`（24 个本地自然小时桶）、`peakWindow`（以 `PEAK_WINDOW_SPAN = 3` 滑动窗口求请求数最多且以总 token 打破平局的最活跃区间，再向内裁掉首尾 `requests === 0` 的空小时，避免稀疏场景虚报未活跃时段）、`peakScheduleHours`（`resolvePeakScheduleHours` 按当前常规工作日解析的峰槽小时）、`peakSplit`（峰/谷请求拆解）、`dayKind`（本地星期一至五 vs 周六日）、`topModel`（请求数最多、平局按模型名字典序）与 `delegation`（主/子代理请求拆解），全部基于 `filterRecordsByRange` 筛选后的记录计算，严格响应顶部日期、项目（含 worktree 与血统归属）与模型筛选。
   - **全局连续活跃天数（`computeGlobalStreak`）**：始终直接读取未筛选的全量 `whole.byDay`（`requests > 0` 的本地自然日），经 `parseUtcDayNumber` 转为 UTC 整数天数，避免本地夏令时 23h/25h 切换破坏相邻日 `=== 1` 判断。`current` 在今日已有记录时从今日回溯，今日尚无记录时从昨日起算并延续历史连胜，确保切换 `1d` 筛选不会截断、次日清晨未发消息也不误归零；界面通过「全局 / Global」徽标显式告知口径差异。
4. **噪声过滤与子代理血统判定（[src/activity-insights.ts](../../../src/activity-insights.ts)、[src/stats.ts](../../../src/stats.ts)）**：
   - `isCompletedConversationOrCompaction` 仅纳入已完成的主对话与上下文压缩请求（`record.kind === undefined || record.kind === 'request' || record.kind === 'compaction'` 且 `record.failureCode === undefined`），排除 `aux`（系统旁路）、`web`（联网工具记录）与 `failure`（失败尝试），避免后台任务扭曲用户习惯分布与主力模型统计。
   - 通过 [src/stats.ts](../../../src/stats.ts) 导出的 `buildLineageIndex(meta)` 构建子-父血统索引，严格仅将 `entry.origin === 'subagent'` 且 `parentSession` 非空的记录计入 `subagentRequests`，普通会话 fork 保留在 `mainRequests`，与会话列表折叠及 `scope` 展开口径保持一致。

## Alternatives considered

- **在「设置 → Token 用量」800×800 弹窗中新增第 6 个「使用习惯」页签**：输在定位冲突与空间噪点——设置弹窗宽窄受限且承担纯账单核对定位，增加非账单页签会挤压五页签切换栏并分散注意力；仅挂载在全宽大屏右下角空槽位，既补齐双列网格末行视觉平衡，又维持设置弹窗纯净。
- **在 `fields=session` 一并返回 `activity` 或由前端从 `whole.byDay` 自行推导**：输在载荷体积与口径缺失——`fields=chip` / `fields=session` 服务于高频流式轮询，附带全站 24h 桶属冗余流量；而服务端下发给前端的 `whole` 响应已剥离逐条明细，前端无法还原本地小时分布、排除 `aux`/`failure` 或按血统索引区分主/子代理，必须在服务端 `scope: 'whole'` 聚合时一次性生成。
- **连续活跃天数跟随顶部日期筛选，或严格要求今日必须有请求才不归零**：输在用户直觉与反误导——在 `1d` 区间下连续活跃若输出 `1 天` 或在次日早晨未开始工作前归零，会让连续记录失去参考价值；改为始终扫描未筛选全量账本并延续昨日进度，再配合「全局」徽标明确区分筛选态指标。
- **黄金时段固定输出 3 小时跨度，或直接按 `parentSession` 判定子代理**：输在数据诚实性——若仅在某单小时有请求却硬显示 3 小时跨度，会虚构零请求时段；而直接按 `parentSession` 归类会把普通 fork 混入子代理占比，因此向内裁剪零小时端点并统一复用 `buildLineageIndex(meta)`。

## Consequences

- **代价**：每次 `scope: 'whole'` 查询会在已加载到内存的 `allRecords` 与 `whole.byDay` 上执行一次线性聚合（无额外文件 I/O）；「使用习惯」仅在全宽大屏展示，只使用设置弹窗的用户需通过侧栏入口进入大屏查看。
- **换来**：全宽大屏双列卡片实现 3 行 6 卡视觉对称而不影响设置弹窗的纯五页签账单定位；`fields=chip` / `fields=session` 轮询零负载增长；习惯洞察同时兼顾筛选灵活性、全局连胜连续性以及对后台旁路/失败/普通 fork 的严格去噪。
