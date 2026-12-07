# DR: 趋势图峰谷可视化、请求池峰标与药丸实时峰谷感知

Status: implemented

## Problem

第一批峰谷定价改造（见 `2026-12-03-peak-offpeak-pricing-ux.md`）解决了北京时间解析、价格表展示与费用卡峰谷分布悬浮卡片问题，但用户在三个高频交互面上仍缺少峰谷上下文：

1. **趋势图缺少时段与费用构成直观对照**：单日 24 小时或单会话时间轴趋势图无法看出哪些柱子落在工作日峰时窗口内；切换到「费用」口径时，每日/每小时/每桶柱子仍为单色，看不出峰时费用与谷时费用的消长关系。
2. **请求池难以定位单次高价请求**：会话用量页的「最新请求」卡片和「实时请求」历史表只展示单次费用，无法快速识别哪几次调用命中了峰时翻倍费率。
3. **对话输入栏缺少实时峰谷提醒**：用户在发长任务或大上下文前看输入栏下方 `CostPill` 时，不知道当前处于峰时还是谷时、距离下一次峰/谷切换还剩多久。

## Decision

> [!NOTE]
> 本决策中的「费用口径存在峰时费用时启用绿/琥珀双色分段柱」视觉逻辑已于 2026-12-04 由 [DR: 费用模式下四桶占比与趋势图按费用分桶并保持可筛选](./2026-12-04-token-mix-cost-mode-bucket-split.md) 取代；`peakSchedule` 轻量载荷、请求池「峰」微标与药丸实时峰谷感知继续生效。

在不改动磁盘 rollup 格式、不增加平价模型载荷与定时器的前提下，补齐三类端到端峰谷展示与交互：

- **线协议与纯计算层（`src/wire.ts`、`src/stats.ts`、`src/trend-bucket.ts`、`src/session-request-details.ts`、`src/stats-route.ts`）**：
  - `src/wire.ts` 新增无 Node 依赖的 `ActivePeakSchedule`、`peakMultiplierOf`、`activePeakScheduleOf`、`peakWindowsInEpochSpan`、`peakWindowsOnLocalDay`、`peakScheduleStatus`；统一以北京时间（UTC+8）整数日历展开并合并峰时区间，使单日 24h 背景带能准确投影到任意宿主本地时区（含夏令时），且倒计时能自然跨越周末定位至下周一早高峰。
  - `UsageDayRow` / `UsageHourRow` / `RequestPoint` 增加可选 `peakCost?: number`（仅 `costState === 'ready'` 且 > 0 时附带），`RequestPoint` 与 `RequestDetailView` 增加可选 `peak?: true`（请求池明细额外携带 `peakMultiplier?: number`），全部在既有遍历中顺手派生，零额外扫描、零 rollup 升级。
  - 会话统计路由（`fields=chip` / `session` / `full`）对当前活跃模型含 `dailySlots` 的会话附带轻量 `peakSchedule`；选取活跃模型时跳过 `kind === 'aux'` 的旁路调用（如标题生成），避免轻量平价旁路模型遮蔽会话主模型的峰谷状态；平价模型完全省略该字段。
- **趋势图峰时背景带与峰谷分段费用柱（`src/client/day.ts`、`src/client/trend-chart/*`、`src/client/TrendChart.tsx`、`src/client/OverviewBoard.tsx`、`src/client/TokenUsageSection.tsx`、`src/client/UsageView.tsx`）**：
  - 单日 24h 图与跨度 ≤ 7 天的单会话时间轴图，当活跃模型含 `dailySlots` 且目标日期命中对应星期时，在网格线下方渲染极轻浅琥珀峰时背景带与顶部细线（周末或纯平价视图不绘制）。
  - 费用口径（`metric="cost"`）仅在序列存在 `peakCost > 0` 时启用双色堆叠柱：谷时及其他为底段柔和翠绿，峰时为顶段琥珀（与 `PeakCostPill` 悬浮卡片色系完全一致），悬停 Tooltip 展示峰/谷费用拆分；平价模型与零峰时数据保持原有单色琥珀柱零视觉变化。图例直接并入已有底部紧凑 `.markerFoot`，不另占新行。
- **请求池峰时微标（`src/client/RequestPool.tsx`、`src/client/UsageView.module.css`）**：
  - 顶部「最新请求」卡片费用旁与历史表费用列内，对 `peak === true` 的已定价请求贴紧凑琥珀「峰」微标，悬停提示峰时倍率与北京时间口径；不新增表格列，仅将费用列最小宽从 60px 微调至 72px。
- **`CostPill` 实时峰谷感知（`src/client/CostPill.tsx`、`src/client/CostPill.module.css`）**：
  - 仅当 `summary.peakSchedule` 存在时，在费用药丸右侧附极简圆点徽标（琥珀「峰」/ 翠绿「谷」；窄视口 `<= 480px` 下隐藏徽标文字收拢为纯颜色圆点，避免挤压宿主统计行），并启动 30 秒轻量定时器实时刷新倒计时（平价模型不启动定时器，卸载严格清理）；点开明细面板后展示紧凑「当前峰谷状态卡」（当前档位与倍率、下次切换时刻与剩余时长、以及已加载时的峰时占比与错峰可省摘要）。

## Alternatives considered

- **在 `fields=session` 下发整张 `pricing` 字典驱动会话趋势图与 `CostPill`** —— `fields=chip` 每条请求都会轮询，传整张定价表会显著放大载荷；改为服务端提取当前会话活跃模型的轻量 `peakSchedule`（仅十余字节的槽位数组，平价模型省略），兼顾最小载荷与客户端零请求实时倒计时。
- **所有费用柱统一改成绿色谷时底色** —— 会改变平价模型用户早已习惯的经典琥珀费用柱外观；改为仅当序列实际存在峰时费用（`hasAnyPeakCost`）时才启用琥珀/翠绿双色分段，纯平价工作负载视觉零变化。
- **在请求池新增独立的「峰谷」列** —— 历史表已有 12–13 列，新增一列会挤压窄屏与默认宽度；将紧凑「峰」微标收入费用单元格并微调费用列下限至 72px，既一眼可见又保持列结构稳定。

## Consequences

- 换来：用户从输入栏药丸、单条请求明细到单日/会话趋势图形成完整的峰谷闭环感知——发请求前知晓当前档位与倒计时、发完后可在请求池与趋势图回溯峰谷费用构成，且对无峰谷模型保持零额外载荷、零定时器与零视觉噪声。
- 代价：单日 24h 柱状图的每小时 `peakCost` 沿用现有 `byHour` 按小时中点估算费率的粒度（整点整小时切换的常规峰槽完全精确，若未来出现半点起止的峰槽则按中点近似）；跨度超过 7 天的单会话时间轴图主动省略峰时背景带以避免密集竖纹干扰阅读。
