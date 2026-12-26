# DR: 极小额花费（`<0.01`）展示精度统一口径

Status: implemented

## Problem

在 DeepSeek 缓存命中单价较低、辅助请求（标题生成等）、新会话前几轮以及切到 USD 显示币种（汇率折算后 `< 0.07￥` 均不足 `$0.01`）等高频场景下，大量真实计费请求与小额聚合的折算花费落在 `(0, 0.01)` 区间。原先 `formatCost` 直接执行 `toFixed(2)`、`formatBudgetNumber` 经两位四舍五入后归零，导致真实已计费的请求、胶囊、总费用卡与预算条被截断为 `0.00￥` / `0.00$` 或 `0 / 200￥`（甚至与 `BudgetBar` 既有的 2% 最小进度条互相矛盾），容易让用户误判为未定价、漏统计或已被排除计费。

## Decision

将极小额花费展示口径统一收口在 `src/client/format.ts`，遵循「展示面简洁区分零费与极小额、高精度按需悬停可见、图表刻度与导出保持纯数值可读性」原则：

1. **统一折算后严格 `< 0.01` 阈值与浮点底噪过滤（`src/client/format.ts`）**：
   - 引入 `COST_ZERO_EPSILON = 1e-9` 与 `COST_SUB_CENT_THRESHOLD = 0.01`，在按 `view.rate` 折算为当前展示币种之后再判定：
     - `converted <= 1e-9`（含 `0`、非正、非有限与 `tree.totalCost - self.totalCost` 等 IEEE-754 减法残余）→ `0.00￥` / `0.00$`；
     - `1e-9 < converted < 0.01` → `<0.01￥` / `<0.01$`；
     - `converted >= 0.01` → `toFixed(2)` + 后置币种符号。
   - 同步提供单一事实来源 `isSubCentCost` 与高精度悬停格式器 `formatCostExact`（默认 4 位小数；`[0.00995, 0.01)` 展至最多 6 位去尾零且绝不进位成 `0.0100`，避免与正文 `<0.01` 矛盾；`< 0.0001` 展至最多 6 位去尾零并在 `< 1e-6` 时兜底 `<0.000001`，避免显示 `0.0000`）。
2. **预算格式器区分已花与上限（`formatBudgetNumber`、`formatBudgetAmount`、`formatBudgetPair`）**：
   - `formatBudgetNumber` 对 `1e-9 < amount < 0.01` 默认返回 `'<0.01'`，使 `BudgetBar` 与 `CostPill` 底部预算的已花金额、月度线性预测与 2% 最小进度条保持一致；
   - `formatBudgetPair` 对右侧配置上限 `limit` 显式传 `{ allowSubCent: false }`，确保预算上限绝不会折叠为 `<0.01`。
3. **趋势图成本模式 Y 轴专用刻度与关键位置按需 `HoverHint`**：
   - `TrendChart` 的 Y 轴刻度与平均线改用 `formatCostAxisTick`（对小额刻度输出 3–4 位去尾零数值如 `0.001￥`、`0.0025￥`），防止全图皆为极小额时纵轴出现多条重复的 `<0.01￥` 标签；Tooltip 与顶部 Scrub 继续复用 `formatCost`。
   - 仅在 `isSubCentCost(cost, view)` 为 `true` 时，在 `RequestPool`（最新请求 footer 与历史表格费用列）及共享的 `costCardDisplay` / `ExcludedCostValue`（覆盖 `OverviewBoard`、`UsageView`、`CostPill` 面板总费及排除计费参考价）挂载单行 `HoverHint` 展示 `formatCostExact`；正常金额与 `0.00` 保持零额外 DOM 与交互。
   - 为 `UsageRows.module.css` 的 `.rowCost` 与 `UsageView.module.css` 的 `.costCellInner` 补齐 `white-space: nowrap`，防止窄屏下 `<` 与数字被拆行。
4. **明确豁免场景**：
   - `src/csv-export.ts` 保持 4 位纯 ASCII 数值以便 Excel / BI 求和计算，绝不输出 `<0.01`；
   - `bill-share-svg.ts` 与 `annual-share-svg.ts` 经 `escapeXml` 自动转义 `&lt;0.01￥` 并兼容年报千分位正则。

## Alternatives considered

- **使用 `< 0.005` 仅修补四舍五入归零区间** —— 该方案在 `[0.005, 0.01)` 区间将金额进位为 `0.01`，既把真实费用夸大近一倍，也会导致两条 `0.006￥` 请求合计 `0.012￥` 时出现 `0.01 + 0.01 = 0.01` 的视觉矛盾，且与悬停精确值（`0.0060￥`）不自洽。采用严格 `< 0.01` 后 `<0.01 + <0.01 = 0.01` 语义诚实且全站统一。
- **直接用 `converted > 0` 判断而不设浮点底噪** —— 前端存在多处费用相减（如主/子会话拆分、侧边对话拆分、峰谷拆分），IEEE-754 累加/减法会产生 `~1e-16` 残余，裸判 `> 0` 会将真实零费误标为 `<0.01￥`。由于真实 1 token 计费即便折算 USD 仍在 `1e-8` 以上，`1e-9` 底噪可在零误杀前提下彻底消除假阳性。
- **在所有列表与表格单元格一律展示 4 位小数或全站铺满 `HoverHint`** —— 常驻 4 位小数会拉宽数值列、破坏卡片/表格扫读密度；在普通金额上铺满 `HoverHint` 则违背界面克制原则。改为正文统一紧凑 `<0.01`，仅在高频排查入口且确为极小额时挂载轻量单行 `HoverHint`。

## Consequences

- 所得：用户一眼即可区分「零费用 / 排除计费（`0.00￥`）」与「真实极小额计费（`<0.01￥`）」，在请求池与总费用卡悬停即可读取精确到 4–6 位的真实花费；预算条文案与 2% 进度条自洽；极小额趋势图 Y 轴刻度保持单调可读；CSV 保持纯数值可算。
- 代价：所有调用 `formatCost` 的金额文本在 `(1e-9, 0.01)` 区间比原先多一个 `<` 字符（约 6–7px，经核对均在各列底宽与 SVG 安全预算内）；上下文健康模块的既有前置符号独立格式器（`GlobalContextHealthPanel.tsx`、`ToolAttributionPanel.tsx`）保持其独立边界未强行并轨。
