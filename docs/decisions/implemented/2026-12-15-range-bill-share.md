# DR: 按区间账单分享图：继承筛选的独立只读快照与年度导出引擎复用

Status: implemented

## Problem

年度报告只在年末限时出现、且固定看整年；用户希望随时把当前一段时间的账单做成可分享的图片。分享图需要同时满足几项约束：

1. **口径一致**：费用、Token、调用数、命中率、每日趋势与模型排行必须能与统计页同一筛选下的数字对上；缓存/错峰节省与「较上期」也应是真实数据算出来的估算，而不是示意值。
2. **不污染统计热路径**：统计页的日常筛选请求高频轮询，不能把区间分享所需的额外聚合（原始记录费率重算、上一区间对比、逐日补齐）挂进 `/token-usage/stats`。
3. **筛选可解释**：从 `导出 ▾` 打开时，分享图的初始日期应承接用户当前看到的日期筛选；项目/模型筛选也应当继续生效，否则图上数字会和页面明显不一致。
4. **既有约束不破**：零新增运行时依赖、纯矢量 SVG → Canvas 2× PNG、深浅主题与中英文跟随、脱敏后不残留原始金额或项目名。

## Decision

1. **独立只读快照路由（[src/bill-share-route.ts](../../../src/bill-share-route.ts)、[src/bill-share.ts](../../../src/bill-share.ts)、[src/wire.ts](../../../src/wire.ts)）**：
   - 新增 `GET /token-usage/bill-share?from=YYYY-MM-DD&to=YYYY-MM-DD[&project=…][&model=…][&includeExcluded=1]`（`BILL_SHARE_PATH`）与 `BillShareSummary` 契约；区间必填且为真实日期、`from <= to`，最长 `BILL_SHARE_MAX_DAYS = 366` 天。路由复用 `routeRejection` 准入、`loadCostedStats`、定价表与不计费供应商配置；支持 `includeExcluded=1` 仅对当前分享请求临时计入不计费供应商费用，不改写全局配置。
   - 主口径直接取自当前筛选的 `CostedSummary`（`total`、`totalCost`、`byDay`、`byModel`、`bySession`），并汇总 `totalLatencyMs`（AI 总时长，与年度报告同口径）；上一区间取紧邻的等长天数，用于 `previousCost` / `previousCostDelta`。
   - 每日数组补齐区间内的零值日；全部模型按 Token 降序排列并取 Top 3，其余归入 `otherModels`；主力项目按 `summary.bySession` 的 Token 汇总。`generatedAt` 使用服务端时钟。

2. **导出菜单入口与轻量弹层（[src/client/ExportMenu.tsx](../../../src/client/ExportMenu.tsx)、[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx)、[src/client/BillShareModal.tsx](../../../src/client/BillShareModal.tsx)）**：
   - 在「导出 ▾」菜单顶部分组加入「生成账单分享图」菜单项，菜单关闭后打开 `BillShareModal`，并把当前的 `from/to/project/model` 与项目显示名传入；弹层不提供任何热点/配文/方案说明。
   - 弹层采用左图右控两栏布局（窄屏自动回退上下排布）：左侧为实时分享图预览，右侧操作栏精简为时间范围（今天 / 近 7 天 / 近 30 天 / 自定义，复用 `DateRangePicker`）、临时「计入不计费供应商」开关、单行复制 PNG / 下载 PNG 按钮与状态行；移除模板切换与分享前隐私行。
   - 初始范围由当前页面的日期筛选推导：匹配三档快捷区间则选中对应预设，否则以当前 `from/to` 打开「自定义」，页面未设日期时回退近 7 天。切换自定义时首次带入当前区间，之后编辑会保留；起止倒置时自动钳制另一端；超过 366 天给出内联提示并禁用导出。
   - 数据请求随有效区间与 `includeExcluded` 状态变化并经 `AbortController` 取消旧请求。

3. **分享图渲染器（[src/client/bill-share-svg.ts](../../../src/client/bill-share-svg.ts)、[src/client/bill-share-ranges.ts](../../../src/client/bill-share-ranges.ts)）**：
   - 导出 `renderBillShareSvg(summary, { theme, lang, label, view })`，固定 560 × 940 纸面，以总 Token 为主视觉，配 2×2 核心指标（总费用、AI 总时长、调用、缓存命中率）、每日 Token 柱图、Top 3 模型（按 Token 排序）与主力项目；纯矢量输出，无外链字体、无 `<foreignObject>`、无 `<script>`。复用年度分享的 `escapeXml` / `truncateText` / `resolveAnnualShareTheme` / `renderDshIconGroup` / `renderPill`，`svgToPngBlob` 生成 2×（1120 × 1880）PNG，并以文件名 `dsh-token-usage-bill-<from>_<to>.png` 下载。
   - 卡片文案随 `lang` 中英文切换，金额按页面 `CurrencyView` 换算；无行数据时渲染空态卡。自定义长区间会缩小柱宽与间距（最长 366 天也不会溢出），单日一根柱保持居中限宽。演示原型从仓库中移除，生产实现由 `tests/bill-share-*.test.ts(x)` 覆盖。

4. **测试与文档**：
   - 服务端新增路由测试覆盖与 stats 同口径的总量/模型/每日、项目与模型筛选、不计费供应商、上一区间、空区间与 400 校验；前端覆盖范围推导、SVG 三模板与脱敏、弹层交互、导出路径；`ExportMenu` 与路由准入清单同步更新。
   - README / README.zh / DETAIL / DETAIL.zh、`CHANGELOG.md` 的 Unreleased 与 `screenshots.json` 同步记录该入口；`scripts/capture-readme-shots.mjs` 新增 `bill-share` 双语镜头，并在 `scripts/demo-fixture.mjs` 的浏览器 fetch 拦截器中提供确定性 `handleBillShare` 快照与真实模式下的 `topProject.name` 脱敏。

## Alternatives considered

- **把区间分享字段直接挂进 `/token-usage/stats`**：输在污染高频统计热路径并把上一区间查询与原始记录重算的成本转嫁给每次筛选；独立只读路由更易做缓存边界与容量限制。
- **在浏览器端从现有 stats 响应里算分享图**：统计响应不含缓存节省、错峰节省所需的逐请求费率身份与项目归属细节；若再拉原始记录会让客户端聚合逻辑与服务端口径分叉。服务端一次性生成快照可复用 `loadCostedStats` 并维持单一真源。
- **让分享图日期固定为「近 7 天」而不继承页面筛选**：输在从带筛选的页面打开时图上的数字与用户正在看的数字不一致；继承后仍保留四档切换，兼顾一致性。
- **单独做一套分享图数据与样式，或继续沿用 Demo 的独立 HTML 原型**：输在重复实现和长期漂移；直接复用年度分享引擎的纯 SVG 基础函数并移除原型，减少需要维护的第二套光栅化链路。
- **提供主题手动开关、导出 HTML 或热点配文**：输在超出「账单分享图」所需操作项。主题跟随宿主即可，HTML 报告已有年度报告承担；分享弹层只保留真正会改变结果或产生动作的控件。

## Consequences

- 获得随时可生成、与当前筛选同口径、支持 4 档日期与 3 种主视觉的账单分享图；数据请求与主统计请求隔离，失败或切换区间时可通过重试/取消恢复；不新增 runtime 依赖，桌面与移动浏览器共用一条 Canvas 光栅化链路。
- 代价：新增一个只读路由、一个服务端聚合模块、一个弹层组件与一个 SVG 渲染器，后续调整分享指标时需同步服务端快照、SVG 模板与双语文案；每打开一次弹层或切换区间会执行两次 `loadCostedStats`（当前区间 + 等长上一区间），以局部计算成本换取前端简洁与口径准确。最长 366 天的限制是防超长区间尾延迟/截图溢出的显式边界。
