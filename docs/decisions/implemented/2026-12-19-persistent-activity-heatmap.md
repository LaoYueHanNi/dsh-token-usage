# DR: 趋势卡三态切换内置常驻多周活跃热力图与按日下钻

Status: implemented

## Problem

年度报告（`src/annual-report.ts`）已具备按自然日着色的贡献热力图，但该入口仅在每年 12 月 1 日至次年 1 月 10 日季节性开放且不随大屏筛选条实时联动。平时在日常用量巡检中，现有日柱状图在 `7d` / `30d` 适合精确读数与四桶/峰谷堆叠，但超过 60 天后柱体变密难以看清周节奏、连续活跃与断档分布；同时若在大屏额外常驻一张全宽热力图卡片，会抬高首屏高度并将核心五维度榜单进一步挤至折页以下。

## Decision

1. **后端多周热力图数据同路由下发（零额外请求）**：
   - 在 `src/wire.ts` 新增 `UsageHeatmapDay`（`{ day, tokens, requests, cost? }`），在 `WholeStatsPayload` 扩展可选字段 `heatmapDays` 与 `heatmapEndDay`（仅 `scope=whole` 全量看板路径返回，且仅序列化有请求的活跃日以保持载荷精简；session / chip 路径不受影响）。
   - 在 `src/stats.ts` 新增 `buildHeatmapDays`，直接遍历已按 `project` / `provider` 收敛后的 `filteredBase.rateRows`，复用与 `attachCosts` 完全一致的 `model` / `provider` 过滤、供应商排费与自定义倍率口径，计算至多 53 整周（371 天）的日汇总矩阵；当 `costState !== 'ready'` 时省略 `cost`。
   - `heatmapEndDay` 锚点规则：当筛选截止日 `to` 缺省或落在近一年窗口内（`[today - 363d, today]`）时固定锚定在 `today`，保证切 `1d` / `昨天` / `7d` / `30d` / `本月` 时热力图时间轴稳定不动、仅高亮边框移动；查询一年以前历史区间或未来日期时锚定至 `to`，确保选中区间始终可见。
   - `src/client/stats-client.ts` 的 `decodeWholeStats` 严格校验 `heatmapDays` 与 `heatmapEndDay`；旧版宿主省略时前端自动回退使用 `byDay` 渲染。
2. **收纳进「趋势」卡片三态切换（`分时 | 累计 | 热力图`）**：
   - 在 `src/client/OverviewBoard.tsx` 趋势卡模式分段器扩展为 `interval | cumulative | heatmap`，不增加任何首屏高度，且主大屏（`variant="page"`）与设置页（`variant="panel"`）共享同一实现。
   - 切入 `heatmap` 模式时：自动隐藏四桶图例并替换为 5 档紧凑色阶图例（`HeatmapLegend`），保留并联动 `Token | 费用` 切换（Token 为绿系分位色阶，费用为琥珀色系分位色阶；定价不可用时回落至 Token）。
   - `src/client/ActivityHeatmap.tsx` 通过 `ResizeObserver` 按卡片实时可用宽度自适应列数（12–52 周：全宽大屏铺满 52 周一整年，中等窗口 26–36 周，390px 窄屏与设置页自动收敛至 12–19 周），单格固定 `13×13px`、零横向溢出，卡片高度与现有趋势图保持等高不跳动。
   - 当前选中的筛选区间在热力图上以边框标识（单日外轮廓、多日内框），悬停或键盘聚焦任意格子弹出带左右/上下避让的详情浮层并联动头部读数；点击或按 `Enter`/`Space` 激活任意活跃日格子即复用 `onDrillDay` 临时切至该日 24h 分时柱图，点击 `← 返回原区间` 时恢复原日期范围与热力图模式。
   - `src/client/ui-prefs.ts` 新增 `trendMode` 偏好持久化（`interval` / `cumulative` / `heatmap`，默认 `interval`），单日下钻导致的临时切回 `interval` 不污染持久化偏好。

## Alternatives considered

- **在「趋势」卡下方或 2×3 网格底部新增常驻全宽热力图卡片** —— 否决。置顶展开会额外占用 ~160px 首屏高度，把项目/会话/模型/供应商榜单压到更深折页；置底则首屏不可见且设置页无法复用。
- **放进「活动习惯」卡片内与 24 小时图切换** —— 否决。半宽卡片最多仅能排下约 16 周，且设置页不展示活动习惯卡，与单日下钻后跳回顶部趋势卡的视线跨度也更大。
- **前端单独新增 `/token-usage/heatmap` 请求** —— 否决。会在进入大屏或切换筛选条件时产生并发二次请求与口径竞态；由 `/token-usage/stats` 在同一次 `loadCostedStats` 流程中基于同一 `filteredBase.rateRows` 一次生成更轻量且 100% 一致。
- **将年度报告入口改为全年常驻** —— 否决。年度报告定位为年末多卡仪式感彩蛋，按整年静态聚合、不随顶部多维筛选联动。

## Consequences

- **所得**：零新增首屏高度、零额外网络请求，大屏与设置页同步获得支持 12–52 周自适应、Token/费用双口径、项目/供应商/模型全联动与单日 24h 下钻的常驻热力图；老宿主载荷无破坏兼容。
- **代价**：柱状图/累计曲线与热力图互斥展示，需通过趋势卡右上角三态切换器切换；`/token-usage/stats` 的 `whole` 响应在活跃天数较多时最多增加 371 条轻量日汇总对象（约 10–15 KB）。
- **主动放弃**：暂不支持在热力图上拖拽框选任意多天区间，仅支持点击单个活跃日下钻 24h 视图。
