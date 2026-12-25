# DR: 大屏 KPI 较上一周期环比 Δ% 与日均指标

Status: implemented

## Problem

在用量分析大屏按 `1d`、`7d`、`30d`、`本月` 或自定义区间查看请求数、费用、总 Token 与缓存命中率时，单看绝对数值难以判断本周期相较上一等长周期是更省还是更贵、用量是增长还是回落，也缺少按区间天数折算的日均消耗参考。账单分享接口（`src/bill-share.ts`）已提供 `previousRangeOf` 与 `daysInclusive` 周期计算，但主大屏 KPI 卡片尚未向用户呈现周期环比与日均指标。

## Decision

1. **服务端同路由聚合上期汇总（零额外网络请求）**：
   - 在 `src/wire.ts` 新增 `PeriodComparison` 类型，并在 `WholeStatsPayload` 扩展可选字段 `periodComparison`。
   - 在 `src/stats.ts` 新增轻量纯函数 `buildPeriodTotals`，在 `loadCostedStats`（`src/stats-query.ts`，仅 `scope=whole` 全量路径）对同时指定 `from` 与 `to` 且跨度在 `1..366` 天的有界区间调用 `comparisonRangeOf(from, to, compare)` 与 `daysInclusive(from, to)`，直接基于已按项目与供应商收敛的 `filteredBase.rateRows` 一次聚合上期 `previousTotal` 与 `previousCost`（完整复用模型/供应商过滤、排费、自定义倍率与 `costState` 规则）；`all` 全部日期、单边半开区间与 session/chip 路径省略该字段。
   - **自然周期对齐策略（可选白名单参数 `compare`）**：默认（`1d` / `昨天` / `7d` / `上周` / `30d` / 自定义）沿用紧邻等长上一周期（`contiguous`）；选中自然周期快捷预设时前端自动传入 `compare` 白名单值以对齐完整自然周期：`thisWeek` → `prev-week`（上周完整周一至周日，如 `12-21–12-25` 对比 `12-14–12-20`）、`thisMonth` / `lastMonth` → `prev-month`（上个完整自然月，如 `12-01–12-25` 或 `12-01–12-31` 均对比 `11-01–11-30`）。
   - `src/client/stats-client.ts` 的 `decodeWholeStats` 严格校验 `periodComparison`，旧版宿主省略时前端静默不渲染次行。
2. **前端「样式 1」单行底行合排 + 次行共享 HoverHint 对照**：
   - 仅在 4 张主 KPI 卡片（请求数、费用、总 Token、缓存命中率）展示，4 张 Token 明细桶（输入/输出/缓存读/写）保持纯净不叠加百分比噪音。
   - `src/client/kpi-comparison.ts` 实现纯计算与格式化：
     - 多日区间（`spanDays >= 2`）在底行紧凑合排 `Δ% · 日均`（如 `↓20% · 10.0￥/日`、`↑40% · 日均 20`）；单日区间（`spanDays === 1`）省略冗余日均，仅展示 `较上期 Δ%`；上期基数为 `0` 或无效时省略百分比，绝不出现 `NaN` / `Infinity%`。
     - 语义色克制区分：费用下降绿、上升琥珀；缓存命中率按百分点差（`±pp`，沿用 `input + cacheRead` 分母口径）上升绿、下降琥珀；请求数与总 Token 使用中性色，不对用量增长强加好坏判断。
     - 费用卡右上角 `PeakCostPill` 原样保留零碰撞；全排费（`totalCost === 0 && excludedCost > 0`）或定价不可用时省略费用环比以保留 `不计入` 参考价；部分排费时底行展示紧凑 `Δ% · 日均` 并将不计费参考价同步纳入悬停对照。
   - `src/client/StatCard.tsx` 与 `RequestsStatCard` 新增可选 `sublineTooltip` 属性，将共享 `HoverHint` 精准绑定在 `cardSubline` 节点上（而非包裹整张卡片），彻底避免与请求数卡内 `FailurePill`/`OverheadPill` 及费用卡内 `PeakCostPill` 的双重浮层冲突，并保证窄屏截断时仍可悬停/键盘聚焦查看完整本期/上期/日均对照。

## Alternatives considered

- **在前端并发二次请求 `/token-usage/stats` 拉取上一周期数据** —— 否决。会翻倍网络请求数并引入两段数据的竞态错位；由服务端在 `loadCostedStats` 中基于同一 `filteredBase.rateRows` 与定价快照一次聚合更快且口径 100% 一致。
- **将环比 Δ% 胶囊放在卡片右上角（`labelExtra`）+ 底行纯日均** —— 否决。费用卡右上角已被 `PeakCostPill`（如 `峰 64%`）占用，在 1180px 9 轨（单卡约 100px 宽）下极易撞车或迫使两类徽标来回让位；底行单行合排让所有主 KPI 卡布局规则完全一致且零顶部冲突。
- **在全部 8 张 KPI 卡片（含 4 个 Token 明细桶）上都展示环比与日均** —— 否决。9 轨一行里同时出现 8 组涨跌百分比视觉噪音过重，稀释核心决策信号。

## Consequences

- **所得**：大屏与设置页在零新增请求、零顶部徽标冲突与零高度失控的前提下，即时呈现请求数、费用、总 Token 与缓存命中率的周期环比、区间日均与悬停明细对照，口径与账单分享、排费、倍率及所有筛选维度 100% 一致。
- **代价**：有界区间下 `loadCostedStats` 增加一次线性扫描 `filteredBase.rateRows` 的轻量聚合，响应体增加约 200 字节的 `periodComparison` 对象；超过 366 天的超长自定义区间不返回环比。
- **主动放弃**：暂不做同比（YoY）或按模型/供应商逐行环比，避免表格与首屏信息过载。
