# DR: 左侧栏底部常驻迷你摘要卡片与三态入口收拢

Status: implemented

## Problem

高频用户希望在不离开当前对话的前提下，在 DSH 左侧边栏一眼扫到今日费用、今日 Token、峰谷定价状态与日预算进度，并能一键直达用量大屏。此前侧边栏仅提供「更多」菜单入口（`sidebar.panellist.actions`）与顶部单行导航（`sidebar.panellist`），后者由宿主接管按钮与标题，无法承载两行状态摘要与进度条；若简单叠加新入口又会在侧边栏出现重复按钮，或引入后台高频轮询拖累空闲性能。

## Decision

- **唯一宿主插槽与降级**：基于 DSH `0.2.1-rc.3+` 至 `0.3.x` 全版本开放的 `sidebar.footer.action`（`kind: 'list'`, `{ wide: boolean }`，堆叠在底部「设置」上方）挂载双态迷你摘要卡片 [SidebarSummaryCard.tsx](../../../src/client/SidebarSummaryCard.tsx)。注册经 `ctx.slots.inject('sidebar.footer.action', ...)` 按需执行并包裹 `try/catch`；若旧宿主或定制壳未声明该插槽，回调永不触发、不启动控制器且零网络请求，自动回落保留「更多」菜单或顶部行，确保不丢入口。
- **配置兼容与三态入口互斥**：Host Config 新增 volatile 布尔字段 `sidebarSummaryEnabled`（默认 `false`），与既有 `sidebarPinned` 保持配置向后兼容；插件设置卡 [TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 将原有「常驻侧边栏」复选框升级为单个三态下拉「侧边栏入口」（`收在「更多」菜单中` / `顶部导航行` / `底部常驻迷你摘要`），解释文案收敛到右侧 `?` + `HoverHint`。运行时以 `sidebarSummaryEnabled` 优先：底部摘要挂载成功时自动注销顶部 `sidebar.panellist` 与 `sidebar.panellist.actions`，彻底杜绝重复入口。
- **轻量路由与空闲零轮询**：`/token-usage/stats` 新增 `fields=sidebar-summary` 裁剪路径，基于 `whole` rollup 内存缓存完成今日切片、日/月预算评估、当前活跃模型峰谷时刻表解析与今日 Top 3 供应商排序，不扫描原始 JSONL `allRecords`。客户端由 [sidebar-summary-controller.ts](../../../src/client/sidebar-summary-controller.ts) 纯事件驱动（仅在挂载、请求结算 `subscribeStatsPayload` / `sessions.list` 防抖、活跃模型切换、跨本地午夜单次定时器、配置/定价更新及切回前台满足脏/跨天/超时条件时拉取），峰谷切换完全由前端本地单次边界 `setTimeout` 驱动，空闲态 0 轮询。
- **克制双态 UI 与窄宽防御**：仅提供 1 套默认关闭的双态卡片——展开态严格保持 2 行紧凑摘要（透明常态融入原版侧栏、hover/激活亮底色、`tabular-nums` 防抖、单一状态位按 `预算超额 > 预算预警 > 高峰 > 平价 > 静默` 仲裁、仅配置日预算时渲染带最小可视头端的 3px 圆角进度条）；收起态（56px 窄轨）退化为 36×36 居中图标加 2px 状态色环。针对宿主 `.footerActions` 横向 flex 现状使用 `@container` 压缩次要标签防多插件并排溢出。悬停复用共享 [HoverHint.tsx](../../../src/client/HoverHint.tsx)（向后兼容扩展富内容 `content`、`interactive` 150ms 跨缝桥接保持、`matchAnchorWidth` + `ResizeObserver` 实时跟随侧边栏宽度对齐，以及 [overlay-position.ts](../../../src/client/overlay-position.ts) 的 `side="right"` 收起态右向弹出），展示今日 3 格 KPI、缓存/输入/输出三段构成条、峰谷切换、预算进度与 Top 1 主要供应商并支持底部直达大屏。

## Alternatives considered

- **把 `sidebarPinned` 原地升级为迷你摘要** —— 会打破已启用顶部轻量导航老用户的预期，且让原本零后台请求的开关隐式引入统计拉取；改用独立默认关闭字段并在 UI 层三态互斥更安全。
- **挂载到 `sidebar.panellist.trailing`（DSH 0.2.3+）** —— 仅支持非交互行尾片段、hover 时被 unpin 按钮覆盖隐藏（`opacity: 0`），且不兼容 `0.2.1-rc.3` ～ `0.2.2` 宿主，无法承载两行卡片与进度条。
- **直接复用 `fields=full` 或定时 `setInterval` 轮询** —— `fields=full` 会触发全量 JSONL、热力图与会话表计算；`setInterval` 在空闲对话时造成无谓后台开销。专用 `fields=sidebar-summary` + 事件驱动刷新显著更轻。
- **提供多套布局切换开关与独立侧栏筛选器** —— 会把侧边栏膨胀成第二个大屏并污染设置卡片；保持克制只做 1 套双态卡片，明细留在 `HoverHint` 与用量大屏。

## Consequences

- 代价：`/token-usage/stats` 多维护一个 `fields=sidebar-summary` 裁剪分支与客户端控制器；若宿主同时存在多个常驻 `sidebar.footer.action` 插件，收起态窄轨宽度仍受宿主横向 flex 布局限制（展开态已由 `@container` 兜底）。
- 换来：默认关闭零打扰，按需开启后在对话流中即可瞄一眼今日费用/Token/峰谷/日预算并一键直达大屏；兼容 `0.2.1-rc.3+` ～ `0.3.x` 全版本且空闲态零轮询。

## Testing

- `tests/config.spec.ts`：校验 `sidebarSummaryEnabled` 布尔合法性与非法值报错。
- `tests/sidebar-summary.spec.ts`：验证 `fields=sidebar-summary` 今日切片隔离、预算快照、峰谷规则、Top 3 供应商与排除计费、空态返回及客户端解码器。
- `tests/sidebar-summary.client.spec.tsx`：验证 `side="right"` 浮层定位、控制器空闲零轮询/请求结算/隐藏标签页延后/跨午夜/本地峰谷翻色，以及双态卡片渲染、优先级仲裁、`HoverHint` 与点击跳转。
- `tests/sidebar-entry.client.spec.tsx` & `tests/token-usage-card.client.spec.tsx`：验证三态入口互斥、旧宿主静默降级及 `CardForm` 暂存提交。
