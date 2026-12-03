# DR: 峰谷定价按北京时间解析与价格表/看板展示

Status: implemented

## Problem

上游 `model-price-table` 对 DeepSeek V4 系（`deepseek-v4-flash` / `deepseek-v4.1-flash` / `deepseek-v4-pro`）已配置完整的工作日峰谷定价（北京时间周一至五 09:00–12:00、14:00–18:00 峰价为谷价 2 倍，周末全天谷价）。本插件计费引擎虽早已通过 `RateKey.slot` 正确区分峰谷计费，但在跨时区正确性与界面可感知性上存在三类缺口：

1. **时区错位**：`resolveRate` 的 `tzOffsetHours` 默认取宿主本地时区（`-new Date().getTimezoneOffset() / 60`）。而本插件仅消费 `currency === 'RMB'` 的定价表，其每日时段与星期按北京时间（UTC+8）定义；非 UTC+8 机器运行插件时，峰谷时段与星期整体偏移。
2. **价格表语义误导**：单模型价格表将带 `dailySlots` 节点的基础价笼统标为「默认」，且不展示 `daysOfWeek` 星期限定，也缺少峰价倍率与时区说明；定价表总览的主行始终显示谷价，即使当前正处于高峰时段也如此。
3. **看板无峰谷可见性**：统计页、全宽大屏与会话用量页签只展示合并后的总费用，用户看不出峰时费用占比，也不知道如果将调用错峰至谷时能省多少钱。

## Decision

在不改动上游定价表 schema 和磁盘 rollup 格式的前提下，在插件侧落地以下三层能力：

- **共享北京时间解析与历史重算**（`src/wire.ts`、`src/pricing.ts`）：
  - 在无 Node 依赖的 `src/wire.ts` 中提供 `SLOT_TZ_OFFSET_HOURS = 8`、`localMinuteOfDay`、`localWeekday`、`matchingDailySlot`、`hasDailySlots`，由服务端计费（`src/pricing.ts`）与客户端总览（`src/client/PricingOverviewDialog.tsx`）共同复用，保证两端匹配逻辑完全一致。
  - `resolveRate` 缺省 `tzOffsetHours` 改为 `SLOT_TZ_OFFSET_HOURS`（UTC+8），显式传参的调用方与单元测试保持原语义。
  - `pricingContextOf` 的历史指纹算法版本由 `3` 升至 `4`，确保曾在非 UTC+8 时区落过冻结汇总的机器升级后自动基于原始日志重选 `RateKey.slot`。
- **价格表与总览实时态**（`src/client/PricingDialog.tsx`、`src/client/PricingOverviewDialog.tsx`、`src/client/locales.ts`）：
  - 当价格节点（模型根 / `timeRule` / `contextTier`）存在 `dailySlots` 时，其基础行文案改为「谷时（其余时间）」，无峰谷节点保持「默认」不变。
  - `slotCondition` 新增 `daysOfWeek` 渲染（连续 3 天及以上折叠为范围如「周一至周五」，成对保留如「周六、周日」，全周或省略不重复标注），并在单模型详情表附峰价倍率徽章（如 `×2`）与「峰谷时段按北京时间（UTC+8）计算」注记。
  - 定价表总览的 `hitNodeOf` 按 `nowMs`（UTC+8）实时判定 `activeSlotIndex` 与 `activeRates`：有峰谷的模型在模型名旁显示「峰时」或「谷时」标签，主行价格与模拟费用排序跟随此刻生效价；高峰时展开行展示「谷时（其余时间）」价格及其他非当前峰槽，谷时展开行展示全部峰槽，避免主行与展开行重复。
- **看板峰谷拆分与错峰可省**（`src/wire.ts`、`src/stats.ts`、`src/stats-route.ts`、`src/client/StatCard.tsx`、`src/client/OverviewBoard.tsx`、`src/client/UsageView.tsx`）：
  - `attachCosts` 遍历现有 `rateRows` 时按 `rate.slot >= 0` 分桶，零额外磁盘字段即可产出 `PeakCostBreakdown`（`peakCost`、`offPeakCost`、`peakRequests`、`peakTokens`、`offPeakSaving`）；`offPeakSaving` 通过 `ratesForKey(rules, { ...row.rate, slot: -1 })` 对峰时行计算谷价差额并钳制下限为 0。无峰时命中或 `costState !== 'ready'` 时省略该字段。`fields=session` 同步透传以支持会话用量页签。
  - 在费用 KPI 卡的 `labelExtra` 位置挂载紧凑琥珀胶囊按钮 `PeakCostPill`（`峰 xx%`），保持同排卡片等高不被撑大；悬停、键盘聚焦或点击胶囊时通过 body portal 弹出富内容峰谷分布卡片（总费用、双色分段占比条、峰/谷费用与占比、峰时请求量/token、绿色高亮「错峰至谷时可省」栏与北京时间口径注记），仅在存在峰时费用时渲染，不在卡片带外额外占用整行空间。

## Alternatives considered

- **等待上游增加 `slotTimeZone` 字段后再修正插件默认时区** —— 周期受限于上游 schema 升级与发布，而本插件已强制校验 `currency === 'RMB'`，当前全部含 `dailySlots` 的模型均为北京时间口径；先行在插件侧固定默认 UTC+8 并留好显式 `tzOffsetHours` 参数，未来上游新增时区字段时直接传入覆盖即可，无破坏性。
- **把峰/谷拆分放到费用卡第三行，或在 KPI 卡片带下方额外铺一条通栏占比横条** —— 卡片新增第三行会把整行 8 张卡片一起拉高；在卡片下方另起通栏横条又会白占整行高度，且与费用卡上的 `峰 xx%` 胶囊重复表达峰值占比语义。改由 `PeakCostPill` 的精美 hover/click 悬浮卡片承载完整占比条与错峰可省明细，既零占地、零语义重复，又保留完整可查信息。
- **在总览主行始终展示谷价，只在旁边加标注** —— 用户在工作日高峰期查定价表比价时，最关心“此刻调用多少钱”；主行跟随此刻生效价并在展开行提供谷价对照，使总览表和模拟费用排序直接反映当前真实账单。

## Consequences

- 换来：非 UTC+8 环境的峰谷计费与 DeepSeek 官方一致；价格表准确表达谷价、星期限定、峰价倍率与北京时间基准；总览主行与模拟排序贴合此刻实时费率；全宽大屏、设置页和会话页签在不改写历史存储结构的前提下直接呈现峰谷占比与错峰节省空间；无峰谷模型与无峰时用量的界面保持零视觉干扰。
- 代价：指纹算法版本升至 `4` 后，所有存量机器首次打开统计页会触发一次性的历史汇总重建；在未接入上游法定节假日日历前，中国法定节假日的工作日仍会按工作日峰槽统计。
