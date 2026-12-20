# DR: 会话用量视图在主列页签与右侧栏之间停靠

Status: implemented

## Problem

会话「用量」页签（`conversation.view`，`id: 'usage'`）占满主列：用户切到它就读不到对话，想边聊边核对 token 与费用只能来回切换。DSH 的右侧栏（`rightbar` → `rightbar.session`，session 作用域）以及社区插件 `dsh-better-sidebar` 正是为此设计的并存容器。此前本插件未接入任何右侧栏槽位，无法让会话用量视图在主列全宽与右侧窄栏之间按会话自由停靠。

## Decision

1. **按会话隔离的停靠状态机（`src/client/usage-dock.ts`）**：
   - 新增 `UsageDockController`，按 `sessionId` 独立维护 `DockState = 'inline' | 'rail' | 'closed'`（缺省 `'inline'`），并拦截空/空白 `sessionId`。
   - 保持主列 `conversation.view` 全局常驻，避免单会话停靠右栏时影响其他会话。在 `'rail'` 状态下直接点击主列顶部「用量」页签会触发 `onInlineMounted` 自动切回 `'inline'` 并关闭该会话的右栏 tab，杜绝双份并存。
   - 对 `UsageView` 的 8 项控制状态（`scope`、`chartMode`、`chartMetric`、`chartAxis`、`includeAux`、`hiddenBuckets`、`selectedModel`、`focusId`）按 `sessionId` 提升缓存，保证 `inline <-> rail` 往返无缝保留筛选与下钻焦点。

2. **复用 `UsageView` 并做右栏聚焦与窄宽适配（`src/client/UsageRailView.tsx`、`UsageView.tsx`、`UsageView.module.css`、`TrendChart.tsx`）**：
   - 右栏适配器直接复用 `UsageView`（`dockMode="rail"`），刻意不传 `contextHealthFeature` 以聚焦实时 token、费用与请求明细，避免在窄栏堆叠重型上下文诊断卡片。
   - 右栏 tab 标题 `UsageRailTitle` 直接消费 `t('view.usage')`，语言切换即时同步；`.root` 窄宽边距切至 `@container usage`，rail 模式移除主列 Composer 底边距，会话 `TrendChart` 保持容器宽度自适应折叠、不启用图内横向滚动（与 [趋势图决策](./2026-12-02-trend-chart-stacked-bars-and-session-model-band.md) 及全局大屏一致；`minWidth` 仅作为组件可选能力保留），`RequestPool` 与 `.modelSingleRight` 补齐 320px~390px 折行与两列适配。

3. **双宿主互斥适配与旧宿主静默降级**：
   - 保持对 `@deepseek-ai/dsh-client-ui-sidebar-right` 零运行时导入与可选注入（不抬高 `engines.dsh >= 0.2.1-rc.3`），无任何右栏宿主时自动隐藏「缩到右栏」入口。
   - 同时支持原生 `sidebarRightTabs` / `sidebarRight` 与 `betterSidebar`，`betterSidebar` 优先且两者互斥：若 `betterSidebar` 后加载，先关闭原生右栏中仍在 `'rail'` 的 tab 并重置状态，再注销原生槽位并切换；`connect` 微任务绑定受 `bsCtx` 作用域活跃标志保护。
   - 原生链路在 `sr.mounted?.getSnapshot() !== sessionId`（含 `undefined`，如处于全局面板）且存在 `openTabIn` / `closeIn` 时优先调用 `*In` 接口，避免 `sr.openTab` / `sr.close` 在无 on-screen 会话时抛错。
   - `betterSidebar` 链路按 `scope?.sessionId` / props / `uiSession.adapter.current` / `sessions.list` / `lastDockedSessionId` 解析会话 ID 并登记 runtime `tab.id`（跨会话复用同一 runtime `tab.id` 时清理旧映射）；`onClose` 按 `scope.sessionId` → tab 对象字段 → `betterSidebarTabIds` 反查 `sessionId` 精准清理；被动跟随的共享右栏在挂载状态下随 `sessionId` 切换同步调 `onRailMounted(next)` 并释放上一会话（`onRailReleased(prev)`），确保右栏打开期间主列与右栏始终严格互斥，未打开右栏时不抢占主列。

4. **页签切换、轻量入场动效与兜底提示**：
   - 复用 `conversation.view` 传入的 `openView` 闭包按 `sessionId` 缓存，挂载 `usage` 后调用 `completeViewRequest()` 避免残留。
   - `dockToRail` 与 `expandToInline` 直接同步提交状态与宿主调用（放弃 `document.startViewTransition` + `flushSync` 及 `.root` 的 `view-transition-name`，避免与宿主 `AppFrame` / `SidebarRight` 原生 300ms `grid-template-columns` 与 `translateX` 过渡冲突、跨宽高比位图拉伸以及长对话同步重挂载阻塞）。
   - `UsageDockController` 记录一次性短时效切换方向（`consumeDockTransition`），仅在显式停靠/展开挂载时给 `.rootInner` 播放纯合成层轻量入场动效（`opacity` / `translateX`，受 `prefers-reduced-motion` 关闭）；右栏初始直接按 `dockMode === 'rail'` 预设窄屏布局，`UsageView` 与 `TrendChart` 的 `ResizeObserver` 采用 leading+trailing 80ms 节流，命中缓存的停靠切换将后台校验请求延迟 350ms 以错开 300ms 动画窗口。
   - `expandToInline` 先调 `ctx.layout?.selectPanel?.(null)` 关闭全局面板，再在 `expandingSessions` 护栏内关闭右栏并调用 `openView('usage', '')`；在 DSH 0.3.0-rc.1+ 中 `openView(view, focus)` 改为强校验 `ConversationViewDefinition.accepts.includes(focus.kind)`（对无 `accepts` 的 `chat` / `usage` 静默 return），因此 `dockToRail` / `onRailMounted` 在调 `openView('chat', '')` 后若 `[data-conversation-tabs]` 首位固定聊天 tab 仍未选中则点击之以维持主列/右栏二选一互斥，`expandToInline` 同样在 `openView('usage', '')` 后若主列「用量」tab 仍未选中则点击 `[data-conversation-tabs] [role="tab"]`（无该容器时回退 `[role="tablist"] [role="tab"]`），仍失败则经 `shell.overlay` 弹出引导 `Toast`。

## Alternatives considered

- **右栏承载全局用量大屏** —— 否决。右栏是会话级容器，全局趋势与排行放进窄栏语义错位。
- **主列与右栏同时渲染两份** —— 否决。同一会话出现双份取数与状态漂移。
- **为 rail 另写独立精简组件** —— 否决。复用 `UsageView` 并通过不传 `contextHealthFeature` 裁剪内容，维护一套状态与图表逻辑更可靠。
- **只适配原生右栏或只适配 `betterSidebar`** —— 否决。`web` 与 `desktop` 两类环境分别使用两种右栏宿主，单边适配会漏掉大量用户。

## Consequences

- 代价：引入控制器与双宿主探测层（约 900 行，含完整状态机与兼容护栏），需要在宿主右栏协议演进时同步回归；刷新恢复后内存 `openView` 缓存为空时需走 DOM 点击或 Toast 引导兜底。
- 换来：用户可边聊边在右栏实时核对当前会话的 token、费用与请求流，多会话互相隔离、往返保留筛选与下钻状态，同时兼容原生右栏、`dsh-better-sidebar` 与旧版 DSH 宿主零退化。
