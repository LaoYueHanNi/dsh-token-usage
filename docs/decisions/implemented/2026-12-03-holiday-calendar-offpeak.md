# DR: 适配定价表节假日日历与 DeepSeek 非工作日全天闲时

Status: implemented

## Problem

上游 `model-price-table`（v151）新增了顶层 `calendars` 字典与 `dailySlots[].calendar` 引用，用于表达 DeepSeek V4 系列“法定节假日与周末（含调休周六日）全天闲时”的真实计费规则。此前本插件仅识别 `dailySlots[].daysOfWeek`，导致：

1. 法定节假日落在周一至周五时，请求计费、趋势图峰时背景带、定价总览实时峰/谷态以及输入栏药丸实时状态都会误判为峰时；
2. 药丸的峰谷切换倒计时仅向后扫描 8 天且跨天仅展示星期几（`周X HH:mm`），面对 9 天春节长假会扫描不到节后首峰或产生跨周同星期歧义；
3. 上游日历更新后，旧的定价上下文指纹（`algorithm: 4`）无法覆盖 `calendars` 语义，不会自动触发历史汇总重建。

## Decision

1. **严格校验与槽位展开（`src/pricing.ts`）**：
   - `coerceCloudPricing` 校验顶层可选 `calendars`（键匹配 `^[a-z0-9-]+$`、`offDays` / `workDays` 为去重合法公历 `YYYY-MM-DD` 日期且两者无交集）以及模型根、`contextTiers`、`timeRules` 下所有 `dailySlots[].calendar` 引用存在性；任一违规使整份 feed 校验失败（`invalid-feed`），保留旧有效镜像。
   - `cloudToTable` 与 `pricingContextOf` 将引用日历的 `offDays` / `workDays`（升序稳定副本）展开挂载到每个 `DailySlot` 上，使客户端组件（价格表、总览、趋势图、药丸）消费单个 `DailySlot` 即可独立完成日历判定，无需额外透传全表 `calendars`。
   - `pricingContextOf` 指纹 `algorithm` 升至 `5`，`offDays` / `workDays` 直接参与语义哈希，日历新增年份或变更日期时自动重建历史汇总。
2. **纯 UTC+8 日期判定与 15 天前瞻（`src/wire.ts`）**：
   - 新增基于整数 UTC 偏移的 `dayKeyFromLocalDayNumber` / `localDayKey`（零宿主时区与 `Intl` 依赖），在 `matchingDailySlot` 与 `peakWindowsInEpochSpan`（顺带覆盖 `peakWindowsOnLocalDay` 与 `peakScheduleStatus`）统一按 `offDays`（强制全天谷时）> `workDays`（跳过 `daysOfWeek`）> `daysOfWeek` 判定。
   - `peakScheduleStatus` 向后扫描窗口从 8 天扩至 15 天，确保 9 天春节长假全程可算出节后首个工作日 09:00 转峰。
   - `ActivePeakSchedule` 保留完整 `offDays`/`workDays`（不按当前日期裁剪），确保用户事后回看历史节假日会话时，趋势图背景带仍准确排除法定节假日。
3. **展示层适配（`PricingDialog.tsx`、`PricingOverviewDialog.tsx`、`CostPill.tsx`、`locales.ts`）**：
   - `slotCondition` 对带 `offDays`/`workDays` 的槽位自动附注简短括号说明（如 `周一至周五（节假日除外）` / `Mon–Fri (excl. holidays)`）；
   - `CostPill` 在距离下次切换 `>= 6` 天时以 `MM-DD HH:mm` 替代 `周X HH:mm`（如 `02-24 09:00 转峰`），消除跨周长假同星期歧义。

## Alternatives considered

- **在 `ActivePeakSchedule` 中按 `nowMs` 前后裁剪 `offDays` 窗口以省字节**：62 个日期仅约 700 字节，但裁剪会导致事后回看历史节假日会话的趋势图时缺失当时节假日记录而误画峰时背景带，得不偿失。
- **在客户端组件各处额外传整张 `calendars` 字典**：需要改动 stats、pricing overview、TrendChart、CostPill、PricingDialog 全部接口协议，而展开到 `DailySlot` 后所有现有消费面零协议扩张即可直接复用。
- **静默忽略非法 `calendar` 引用并回退到 `daysOfWeek`**：与本插件对 `aliasPatterns` 严格拒绝损坏 feed、保留旧有效镜像的安全策略不一致，可能悄无声息地用错误峰价污染账本。

## Consequences

- **升级后的自动重算**：`algorithm` 升至 5 后，升级后的首次统计读取会按原始记录重建一次历史汇总（请求数和 token 不变，法定节假日历史费用立即修正为谷价）。
- **无破坏性兼容**：不含 `calendars` 的旧镜像（v150 及之前）继续无缝工作；上游推送 v151+ 后，用户点击「同步定价表」或重启 DSH 即刻生效。
