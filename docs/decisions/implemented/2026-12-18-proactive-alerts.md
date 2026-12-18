# DR: 主动轻提醒（DeepSeek 峰谷切换 + 消费预算越线）

Status: implemented

## Problem

插件已具备 DeepSeek 分时段/法定节假日峰谷计费展示与消费预算（全局 + 按供应商）评估/硬熔断能力，但此前仅在用户主动看图或对话触发熔断拦截后才感知：

1. **错过低谷/峰时窗口切换**：用户停留在首页、对话或后台处理其他任务时，常在 `×2` 峰时开窗前数分钟误发大任务，或不知道已切回 `×1` 谷时。另一方面，完全不使用峰谷定价模型的纯平价用户不应被任何峰谷提示或空转定时器打扰。
2. **预算越线缺少实时温和预警**：消费接近阈值（`warn`）或触达上限/暂停新对话（`exceeded` / `blocked`）时，仅靠输入框小药丸的微点或报错提示不够及时；但若在客户端重复弹窗、写入冗余磁盘状态或引入臃肿多行卡片，又会制造视觉噪音与跨刷新重复提醒。
3. **跨 DSH 版本与前后台形态兼容**：插件需同时兼容 DSH `0.2.1-rc.3` 与 `0.3.0-rc.1`，支持应用内深浅主题、`390px` 窄屏避让底部输入栏，并在标签页切后台时支持可选的系统通知降级。

## Decision

1. **严格限定两类确定性事件与零 I/O 共享评估内核（[src/alerts.ts](../../../src/alerts.ts)、[src/wire.ts](../../../src/wire.ts)）**
   - 仅实现 **DeepSeek 峰谷切换提醒**（进入 `×2` 峰时前 `5 / 10 / 15` 分钟预告 + 切入 `×1` 谷时 `[0, 5m]` 轻提示）与 **消费预算越线提醒**（联动全局及单供应商日/月预算，首次跨过 `warn` 与首次触达 `exceeded` / `blocked` 各提醒一次），明确不扩展订阅配额告警（保持 `src/quota/*` 零耦合）。
   - `wire.ts` 导出 `slotAppliesOnDay` 与 `scheduleAppliesOnEpochDay`，复用 [节假日日历模型](2026-12-03-holiday-calendar-offpeak.md) 遵循的北京时间（`UTC+8`）与 `offDays > workDays > daysOfWeek` 判定；`evaluatePeakAlerts` 与 `nextPeakAlertWakeMs` 统一基于 `peakWindowsInEpochSpan` 生成的真实峰槽运算，周末与法定节假日白天全天静默，同时准确处理跨午夜边界（如周五 `24:00` 切周六 `00:00` 谷时、周日 `23:50` 预告周一 `00:00` 开峰），并按模型品牌（如 `deepseek-chat` 与 `deepseek-reasoner` 合并为 `DeepSeek`）去重。
   - `evaluateBudgetAlerts` 复用 [全局预算](2026-12-06-budget-limit-and-hard-block.md) 与 [供应商预算](2026-12-16-provider-scoped-budget.md) 快照，跳过已排除计费的供应商，按高危优先排序；`ok → exceeded` 跳变直接发超支提示，不补发过期预警；去重键纳入当前预算限额（`limit`），用户通过「调高上限」调整额度后再次触达新阈值/上限可正常提醒。

2. **增量可热更新配置与零新增磁盘账本（[src/index.ts](../../../src/index.ts)、[src/client/card-form.ts](../../../src/client/card-form.ts)、[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)）**
   - 在 `Config` 中增量新增 `.volatile()` 可选 `alerts` 对象（`enabled: true`、`inAppToast: true`、`osNotification: false`、`peak: { enabled: true, leadMinutes: 10, notifyOffPeak: true }`、`budget: { enabled: true }`），严格通过 `validateAlertsConfig` 校验未知键与取值，老配置缺省 100% 向下兼容。
   - `TokenUsageCard` 增加紧凑型「主动轻提醒」设置区（复用 `HoverHint` `?` 徽标与 `MenuSelect`，在用户主动开启后台系统通知时按需请求 `Notification.requestPermission()`，拒绝/不支持时静默降级）。保存后通过 `SyncedConfig` 与 `ALERTS_CONFIG_CHANGED_EVENT` 热生效；全恢复默认且无非默认继承层时调用 `unset('alerts')` 保持干净配置层。
   - **同周期幂等去重与「今日静音」持久化到 `localStorage`**（`AlertsLedgerStore`，键名 `dsh-token-usage:alerts-ledger:v1`），去重键按 `事件类型 × 周期/窗口 × 范围 × 等级(× 限额)` 编排；每次读写前自动与共享 `localStorage` 合并同步以协调多标签页，跨自然日自动清理过期日级键，保留未来跨午夜次日键与活跃月度 `YYYY-MM` 键，不新增磁盘账本文件。

3. **轻量 `fields=alerts` 通道复用与零闲置定时器调度（[src/stats-route.ts](../../../src/stats-route.ts)、[src/stats-query.ts](../../../src/stats-query.ts)、[src/client/stats-client.ts](../../../src/client/stats-client.ts)、[src/client/proactive-alerts-controller.ts](../../../src/client/proactive-alerts-controller.ts)）**
   - 在既有 `/token-usage/stats` 路由增量支持 `fields=alerts` 轻量快路径（复用宿主 `routeRejection` 与同源守卫，不新增未授权路径），通过 `loadAlertsStatsBase` 跳过明细过滤汇总与 `attachCosts`，仅计算 `budget` 与当前会话所选模型 / 最近 7 天活跃非排除非旁路（过滤 `kind === 'aux'`）模型中的峰谷规则列表（`peakSchedules`）。
   - 控制器通过 `subscribeStatsPayload` 被动搭便车复用 `CostPill` 与 `UsageView` 已拉取的 `chip` / `session` / `whole` 响应；仅在启动、会话或模型切换、焦点陈旧回归及定价/预算热变更时按需拉取 `fields=alerts`。当未启用峰谷提醒或 `peakSchedules` 为空（平价模型用户）时，`nextPeakAlertWakeMs` 返回 `null`，维持 **0 个后台常驻定时器**；被「今日静音」后跳过当天剩余峰谷唤醒。

4. **极简两行 Portal Toast 与后台 Web `Notification` 分流（[src/client/ProactiveAlertToast.tsx](../../../src/client/ProactiveAlertToast.tsx)、[src/client/proactive-alert-copy.ts](../../../src/client/proactive-alert-copy.ts)、[src/client/index.ts](../../../src/client/index.ts)）**
   - 在 `ctx.effect(() => ctx.slots.inject('shell.overlay', ...))` 中挂载 `ProactiveAlertHost`（兼容 DSH `0.2.x` `sessions.list.current` 与 `0.3.0-rc.1` `uiSession.adapter.current` / `retainedBy.mainView`，且不改变顶层 `export const inject` 契约），并将 `ProactiveAlertToastStack` 通过 `document.body` Portal 固定于右下角，动态测量 `[data-composer-card]` / `[data-composer-dock]` 避免遮挡输入栏，并在 `<= 420px`（含 `390px`）窄屏自适应左右留边。
   - 严格保持极简两行：第 1 行语义色点 + 一行事实标题 + `✕`；第 2 行等宽数值/时段 + 仅预算越线提供轻量「调整预算 / 调高上限」跳转链接（峰谷提示不强加操作按钮）+ `今日静音`。最多同屏 2 条且按严重度保护高危告警不被低危驱逐（未展示条目不提前写入去重），悬停或聚焦联合暂停 `5.5s` 自动消失倒计时。当 `osNotification: true` 且 `document.hidden === true` 时改走极简 `Notification`（标题 + 短数值，点击 `window.focus()` 并直达预算设置），权限未授或宿主不支持时静默降级不报错。

## Alternatives considered

- **在服务端通过 SSE / WebSocket 推送实时提醒** —— 否决。会新增连接生命周期、跨宿主 RPC/路由鉴权兼容负担，且峰谷切换完全是静态本地时钟的确定性函数，浏览器本地仅在存在峰谷模型时按单次 `setTimeout` 切片唤醒即可实现零网络唤醒与零闲置心跳。
- **复用或扩展后端账本文件保存「已提醒 / 已静音」状态** —— 否决。提醒疲劳控制属于当前客户端会话体验状态，不应扩大服务端持久化格式兼容面与文件锁竞争；`localStorage` 支持跨刷新幂等、跨日自动淘汰，并在受限环境中静默无感退化。
- **在 Toast 内展示多行说明、分类胶囊标签或独立配额提醒** —— 否决。过多信息元素会打断对话工作流并侵占 `390px` 窄屏空间；配额接口形态在第三方厂商间差异大且存在高频抖动误报，明确隔离在本次范围之外。

## Consequences

- **代价**：新增客户端控制器、极简两行 Portal Toast 样式与 `fields=alerts` 协议变体，需要在前后端共享维护纯函数 [src/alerts.ts](../../../src/alerts.ts) 及其对应的中英文双语字典；多浏览器标签页分别依赖各自同源 `localStorage` 协调同周期去重。
- **收益**：使用 DeepSeek 峰谷模型或设置消费预算的用户在全界面均可获得克制、不打扰、可静音的切换预告与越线保护；未使用峰谷与预算的用户保持零 UI、零轮询、零定时器负载；通过 `ctx.effect` 与卸载清理保证 DSH `>=0.2.1-rc.3` 与 `0.3.0-rc.1` 下零泄漏退出。
