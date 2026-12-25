# DR: 前端 UI 偏好双层持久化与日常体验增强

Status: implemented

## Problem

1. 主统计页（`TokenUsageSection`）的日期范围、详情维度、视图切换、各维度排序及订阅额度页（`quota-overview`）的自动刷新间隔均为组件内临时状态，关闭弹窗或切换页面后即重置回默认值。
2. 桌面端 WebView 容器存在两种宿主环境：固定 origin 时 `localStorage` 可跨重启持久化；而随机端口启动或禁用 `localStorage` 时，纯 `localStorage` 方案会失效。
3. 快捷日期缺少高频的「昨天」与「本月」，主统计页缺少手动刷新入口与最近更新时间提示，月预算条在月中缺少月底超支风险预估。同时本次优化需在不改动后端数据 schema 与保持 DSH 双宿主兼容的前提下落地。

## Decision

1. **双层前端 UI 偏好缓存（`src/client/ui-prefs.ts`）**：
   - 采用「模块级内存缓存 + `try/catch` 包裹的版本化 `localStorage`（key 为 `dsh-token-usage:ui-prefs:v1`）」双层存储：在单次运行生命周期内由内存缓存 100% 兜底，在固定 origin 环境下通过 `localStorage` 跨重启落盘。
   - 读写均执行严格的白名单枚举与类型校验，损坏或旧格式静默回退默认值。
   - **存储边界**：快捷日期预设按相对枚举（`'1d' | 'yesterday' | 'thisWeek' | '7d' | 'lastWeek' | '30d' | 'thisMonth' | 'lastMonth' | 'all' | 'custom'`）存储而非固定日期，确保次日打开自动跟随最新日期；仅在 `custom` 时保存 `customRange`。记忆视图与排序偏好（`detailMode`、`pageView`、`projectSort`、`modelSort`、`modelPerfView`、`providerSort`、`sessionSort`、`trendMode`）及配额页 `quotaIntervalSec`。明确不记忆瞬时的 `filters.project`、`filters.model`、`drillOrigin` 及错误态，避免用户误判数据缺失。
2. **快捷日期补齐与重叠消歧（`src/client/day.ts`、`src/client/TokenUsageSection.tsx`）**：
   - 新增纯函数 `yesterdayRange`、`weekToDateRange`（本周一至今天）、`lastWeekRange`（上周一至上周日）、`monthToDateRange` 与 `lastMonthRange`（支持注入 `now` 作为测试 seam）。
   - `detectDatePreset` 在匹配具体日期范围时优先尊重当前选中的预设，避免每月 1 日「本月」与 `1d` 重合时下拉框错跳回 `1d`。
3. **主统计页手动刷新与更新时间（`src/client/TokenUsageSection.tsx`）**：
   - 在数据目录提示行右侧对齐展示最近一次 `ready` 完成时间戳（`HH:mm`）与复用 `retry` 回调的刷新按钮，风格与 `GlobalQuotaPanel` 保持一致。
4. **月预算月底线性外推（`src/client/BudgetBar.tsx`）**：
   - 纯客户端计算 `projected = (item.spent / elapsedDays) * totalDaysInMonth`，仅对 `period === 'monthly'` 且 `costReady && item.spent > 0 && item.limit > 0` 展示；超出 `item.limit` 时以警告/超限色调提示。

## Alternatives considered

- **将 UI 偏好存入后端插件配置（`dsh-settings`）**：虽然可跨端口与跨设备同步，但会污染插件配置表单、引入额外的异步保存往返并耦合宿主 schema，且高频切换日期/排序不应触发配置落盘。双层客户端缓存零侵入且响应即时。
- **在客户端存储解析后的绝对 `from`/`to` 日期**：会导致次日打开「1d」或「本月」时仍停留在昨天的旧日期。存储相对预设枚举并在挂载时解析为当前本地日期彻底避免了该问题。
- **在后端路由计算并下发月预算预估字段**：需要修改 `/token-usage/stats` 与 `BudgetSnapshot` 协议，违反零后端 schema 变更与双宿主兼容约束；月度已用金额与当前日期在前端已完备，纯前端计算即可满足。

## Consequences

- **所得**：关闭弹窗或切换页面不再丢失常用视图、排序、时间预设和配额刷新频率；在禁用 `localStorage` 的受限 WebView 中单次会话内依然稳定生效；月预算条可在月中直观预警月底超支风险。
- **代价**：当桌面端每次重启更换随机端口且未持久化 origin 存储时，偏好仅在当次运行期间保留，跨重启仍会回到默认值；测试套件中渲染 `TokenUsageSection` 的用例需在 `afterEach` 调用 `clearUiPrefsCache()` 以避免模块内存缓存跨用例污染。
