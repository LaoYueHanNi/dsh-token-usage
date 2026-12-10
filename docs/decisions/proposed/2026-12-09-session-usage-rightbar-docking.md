# DR: 会话用量视图在主列页签与右侧栏之间停靠

Status: proposed

## Problem

会话「用量」页签（`conversation.view`，`id: 'usage'`）占满主列：用户切到它就读不到对话，想边聊边核对 token/费用只能来回切换。DSH 的右侧栏（`rightbar` → `rightbar.session`，session 作用域）正是为此设计的并存容器：文件、终端、子代理等 tab 都在里面与对话并排。

本插件从未接入右侧栏：`src/client/index.ts` 只注册了 `main`、`conversation.view`、`conversation.composer.dock`、`conversation.input.right`、`settings.section`、`sidebar.panellist(.actions)`、`tool.call.toolview`、`conversation.chat.node`、`plugins.bundle.config`，没有任何 `sidebar.right.*` 注册；`package.json` 的 `dsh.client.inject` 也未声明 `@deepseek-ai/dsh-client-ui-sidebar-right`。历史决策只覆盖左侧栏入口（[更多菜单](../implemented/2026-10-24-sidebar-more-menu-entry.md)、[常驻侧边栏](../implemented/2026-10-25-sidebar-pin-setting.md)），右侧栏从未被评估，属于漏掉的候选而非被否掉的方案。另有一条仅涉及右栏收窄时浮层定位的旧决策（[composer 浮层 body portal](../implemented/2026-12-02-composer-overlays-body-portal.md)），与本提案不同主题。

目标形态：用量视图可在「主列页签」与「右侧栏」之间按会话独立停靠，同一会话在同一时刻只渲染一份；缩进右栏后主列回到对话，右栏可展开回页签，关闭右栏回到对话，在右栏停靠期间点主列「用量」页签则直接弹回主列。

## Proposal

**1. 按会话隔离的停靠状态机。** 客户端插件内新增不注册进任何槽位的控制器，按 `sessionId` 维护 `Map<SessionId, Dock>`，其中 `Dock = 'inline' | 'rail' | 'closed'`（缺省为 `'inline'`）：

- `inline`：主列 `conversation.view` 的 `usage` 页签正常渲染，该会话的右栏 tab 不存在；
- `rail`：该会话的右栏 tab 存在，主列切回 `chat` 页签；
- `closed`：两侧都不渲染该会话的用量视图（用户显式关闭右栏 tab 后回到对话）。

保持 `conversation.view` 全局常驻注册（不按单会话状态 `dispose`），避免切到其他会话时「用量」页签消失。当某会话处于 `rail` 态且用户主动点击主列顶部「用量」页签时，控制器将其解释为“展开回主列”——自动切回 `inline` 并关闭该会话的右栏 tab，避免主列空白或双份并存。所有入口（页签内「缩到右栏」、右栏内「展开」、右栏关闭按钮、主列点回页签）只调用控制器，不允许各处自行开合右栏。

**2. 复用 `UsageView`，补齐跨停靠状态保持与窄宽适配。**

- **组件复用、内容聚焦与状态提升**：`UsageViewProps` 已全部为传入式（`useSession`、`useSessions`、`useProjection`、`sessionId`、`t` 及可选回调），右栏适配器直接消费 `sidebar.right.pane.tab`（`scope: 'session'`）自动注入的标准套件并补齐插件回调。右栏聚焦实时 token、费用与请求明细，**第一期不向其传入 `contextHealthFeature`**——直接复用 `UsageView` 现有开关隐藏 `ContextHealthCard`（不新增组件分支），需要上下文健康度诊断或手动压缩时展开回主列页签查看。对跨停靠会丢失的 `UsageView` 视图控制状态（`scope`、`chartMode`、`chartMetric`、`chartAxis`、`includeAux`、`hiddenBuckets`、`selectedModel`、`focusId`），在插件级按 `sessionId` 提升并缓存，使缩进与展开无缝保留当前筛选与下钻焦点。
- **窄宽容器适配**：不为 rail 另写独立布局分支，但修正现有 CSS 在 320px~480px 右栏下的挤压问题——将 `.root` 的窄宽边距规则从 `@media (max-width: 600px)` 改为基于 `@container usage`、在 rail 模式下移除主列 Composer 底边距并允许必要时横向滚动；为 `TrendChart` 增加最小宽度下限与横向滚动容器；为 `RequestPool` 最新请求卡片的 `.requestMetrics` 在 `@container usage (max-width: 390px)` 补 2 列规则，避免长数值溢出。

**3. 双宿主适配，同一时刻只注册一个。**

- **原生链路（DSH `ui-sidebar-right`）**：保持可选注入与纯 `import type`（兼容 `engines.dsh >= 0.2.1-rc.3` 旧宿主），通过 `ctx.inject(['sidebarRightTabs', 'sidebarRight'], …)` 等待服务挂载：
  - 在插件自己的 `ctx.effect` 内调用 `ctx.sidebarRightTabs.register({ id, kind, title, guide })`（其返回的幂等 disposer 必须随插件生命周期释放）；
  - 在 keyed 槽位 `sidebar.right.pane.tab` 与 `sidebar.right.pane.tab.title` 以相同 `key = id` 注册 body 与 title；
  - 开合与关闭监听统一走 `ctx.sidebarRight.openTab(kind, options?)`（自动展开右栏）、`ctx.sidebarRight.close(tabId)` / `hide(tabId)` 与 `ctx.sidebarRight.registerCloseHandler(kind, handler)`（不调用 `layout.openRightbar`，该接口仅用于右栏向 `AppFrame` 汇报布局而不改变展开态）；
  - 结合 `ctx.sidebarRight.openTabs` 与 `useTabInfo()` 同步已打开 tab 态，弥补 `registerCloseHandler` 仅在显式关闭/替换时触发（折叠右栏、切会话、刷新不触发）的语义边界。
- **better-sidebar 链路**：探测到 `ctx.get('betterSidebar')` 时优先切换至 `betterSidebar`（`registerTab({ id: 'dsh-token-usage:usage', title, component, dedupeKey: () => 'usage', onClose })`、`openTab` / `closeTab`）；若 better-sidebar 后加载，立即注销原生注册并切换，确保同一时刻只存在一个宿主适配层。

**4. 页签切换复用宿主 `openView` 并补齐边界兜底。** 宿主无公开的切页签 Cordis 服务（`conversationStore` 为 `ui-conversation` 私有实现），`conversation.view` 渲染时会向组件传入 `openView(view, focus)`（底层调用 `activateView(sessionId, view)` 与 `actions.openView(view, focus)`）。源码已确认同会话切到 `chat` 后缓存的 `openView` 闭包依然有效，且 `ChatView` 完全忽略 `viewRequest`：

- 缩进右栏时在 `UsageView` 内调用 `openView('chat', '')`，主列回对话；
- `UsageView` 挂载时按 `sessionId` 缓存最新的 `openView` 回调；右栏「展开」时先检查若当前处于全局面板则调用 `ctx.layout.selectPanel(null)` 回到对话主列，再在 `try/catch` 内调用缓存的 `openView('usage', '')`；
- 当缓存缺失（例如原生右栏通过 `localStorage['dsh.sidebar-right.v1.' + sessionId]` 刷新恢复后）或会话重建导致旧闭包抛错/失效时，关闭右栏并切回对话主列，同时给出可解释的兜底提示引导点击顶部「用量」页签（或提供跳转主列用量大屏的动作），不静默无响应。

**5. 动效与降级。** 宿主原生右栏已自带 `transform` 滑入（`data-sidebar-right-opening` / `@starting-style`）与 `AppFrame` 列宽过渡（`data-animating`）。两侧根节点可尝试共用 `view-transition-name: usage-screen`，在 `document.startViewTransition` 内配合 `flushSync` 完成卸载/挂载切换；若实测与宿主自身滑入动画冲突、宿主运行时未导出 `flushSync`、浏览器不支持 View Transitions 或开启 `prefers-reduced-motion`，统一降级为轻量淡出加宿主自身滑入（使用 `flushSync` 前需在 `src/client/react-dom.d.ts` 补齐类型声明）。

## Alternatives considered

- **右栏承载全局用量大屏**：否决。右栏是 session 作用域（`rightbar.session`），全局趋势与项目排行放进去语义错位；需要宽度时又退化成"另一块主列"，回到离开对话的老问题。
- **两个入口并存（页签 + 右栏各一份）**：否决。同一份用量在两个渲染树同时存在，状态漂移且违背"统一不重复"的明确要求。
- **全局单一 `Dock` 状态 + `rail` 时 `dispose` `conversation.view`**：否决。`conversation.view` 是全局槽位而右栏是 per-session；单会话进入 `rail` 就注销全局槽位会让其他会话丢失「用量」页签，且重新注册时 `resolveActiveView` 会把原本停在 `usage` 的会话意外拉回 `usage`。改为按 `sessionId` 维护状态并保持页签常驻，点回页签直接弹回 `inline` 更一致。
- **只注册 better-sidebar，或只注册原生**：否决。两个 profile 实际都在用：`web` 是原生右栏，`desktop` 装了 `dsh-better-sidebar`；只做一端会让另一端用户没有入口。
- **依赖 better-sidebar 对原生 tab 的自动接管**：否决。那是第三方插件的实现细节，版本演进即分叉；由本插件探测并只注册一个宿主更可控。
- **为 rail 写独立紧凑组件**：否决。右栏复用同一个 `UsageView`，仅通过不传 `contextHealthFeature` 聚焦 token/费用内容，并在现有样式中补齐 `@container` 边距与窄宽保护，避免双组件引入两套图表与两套取数。
- **右栏同步展示上下文健康度卡片**：暂不放入。右栏窄宽垂直空间有限且边聊场景以盯 token/费用/请求为主，`ContextHealthCard` 信息重、内部折叠态与浮层多；通过不传 `contextHealthFeature` 即可零分支隐藏并省去其状态提升，需要诊断或手动 `/compact` 时展开回主列即可。
- **用 `conversation.session.header.views.actions` 的 `onOpen` 做桥切页签**：未选。该槽位由“更多会话视图”菜单渲染，仅在展开折叠菜单时存在，无法作为常驻桥；缓存 `openView` 更直接且不依赖额外槽位注册。
- **不做动效、直接开合**：否决。用户明确要求"往右边缩"的过渡；优先探索 View Transitions，与宿主滑入冲突时降级为淡出 + 宿主原生滑入。

## Acceptance criteria

- `inline` 状态：用量页签全宽显示，该会话右栏无用量 tab；
- 点「缩到右栏」：该会话右栏出现用量 tab 且主列切回 Chat，页签侧不再渲染用量内容；切换过程有收缩过渡（或按降级规则）；
- 右栏点「展开」：右栏关闭、主列回到完整用量页签（含上下文健康度卡片），且完整保留该会话的视图控制状态（`scope`、图表模式/指标/轴、桶筛选、模型高亮、子代理下钻焦点）；
- 右栏内容聚焦：右栏不渲染 `ContextHealthCard`（未传 `contextHealthFeature`），首屏聚焦 KPI、趋势图与请求明细；
- `rail` 状态下直接点击主列顶部「用量」页签：自动切回 `inline` 并关闭右栏用量 tab，不出现主列空白或双份渲染；
- 多会话隔离：会话 A 停靠在右栏时，切到会话 B 仍可正常在主列使用「用量」页签，互不干扰；
- 关闭右栏 tab：回到对话，无残留用量渲染；
- 窄宽可读性：右栏宽 320px~480px 时无主列 Composer 底边距残留、`TrendChart` 保持可读最小宽度（可横向滚动）、`RequestPool` 最新请求指标不横向溢出；
- 刷新恢复与旧宿主兼容：刷新后右栏恢复的用量 tab 点「展开」走可解释兜底而非静默失效；旧宿主（无右栏服务）下「缩到右栏」入口整体隐藏；
- better-sidebar 环境与原生环境各验证一次；
- 单测覆盖：按会话隔离的状态机互斥、跨停靠状态保持、双宿主只注册一个、缓存 `openView` 缺失或抛错时的降级路径；
- `node docs/decisions/check.mjs` 通过。

## Risks

- **better-sidebar 真实签名与版本差异**：`dsh-better-sidebar` 不在 `deepseek-harness` 源码中，其 `registerTab`/`openTab`/`closeTab` 签名与销毁行为必须在实机环境验证；适配层需做最小字段探测与降级。
- **`openView` 缓存闭包在会话重建后失效**：同会话内切 tab 已源码确认有效，但若会话脱离 `recentViews` 销毁后重建，旧闭包的 `BoundActions` 会孤立或 `activateView` 抛 `unknown session`；需加异常保护并结合 `layout.selectPanel(null)` 与兜底提示。
- **刷新后右栏持久化恢复导致缓存为空**：原生右栏 `openTab` 打开的 page tab 会持久化到 `localStorage['dsh.sidebar-right.v1.' + sessionId]` 并在刷新后恢复，此时内存中的 `openView` 缓存必然缺失，兜底体验必须清晰可用。
- **`viewRequest` 残留**：`openView(view, focus)` 会写入一次性焦点请求，`ChatView` 已确认忽略它；展开回 `usage` 时应在挂载后调用 `completeViewRequest()` 避免残留。
- **View Transitions 与宿主自身滑入动画冲突**：宿主右栏已有 `transform` 滑入（`@starting-style`）与 `AppFrame` 列宽过渡，`startViewTransition` + `flushSync` 可能出现双动画叠加或截帧错位；同时需验证宿主运行时 `react-dom` 是否导出 `flushSync`。
- **窄宽可读性与版本门槛**：320px 右栏下图表与卡片需实测视觉效果；原生右栏包位于 `0.2.3-alpha.2+`，坚持可选注入与纯 `import type` 可避免抬高 `engines.dsh`（当前 `>=0.2.1-rc.3`），但需确认不把 `@deepseek-ai/dsh-client-ui-sidebar-right` 误打进 `tsdown` 产物或破坏旧宿主加载。

## Plan

- **阶段 0（实机前置验证）**：在装有 `dsh-better-sidebar` 的环境核对 `betterSidebar` 真实 API 与生命周期；验证宿主运行时 `react-dom` 的 `flushSync` 导出及 `startViewTransition` 与原生右栏滑入动画的兼容性。（原生 `sidebarRightTabs` / `sidebarRight`、`openView` 闭包与 `ChatView` 行为已通过宿主源码核实。）
- **阶段 1（状态提升与原生链路）**：按 `sessionId` 抽出 `UsageView` 视图控制状态与停靠控制器；`UsageView` 接入 `openView`、`completeViewRequest` 与「缩到右栏」按钮；接入原生 `sidebarRightTabs` + `sidebar.right.pane.tab(.title)` + `sidebarRight.openTab/close/registerCloseHandler`，验证旧宿主隐藏入口。
- **阶段 2（better-sidebar 链路与互斥收口）**：同一适配层接入 `betterSidebar` 探测与热切换注销；收口多会话隔离、主列点回「用量」页签自动弹回 `inline`、全局面板回切与刷新恢复兜底；补齐单测。
- **阶段 3（窄宽适配）**：改造 `UsageView.module.css` 容器查询边距与 rail 底边距，为 `TrendChart` 补最小宽度滚动保护，为 `RequestPool` 最新请求 `.requestMetrics` 补 `<= 390px` 两列布局。
- **阶段 4（动效与验收）**：接入 View Transitions 或降级方案，验证 `prefers-reduced-motion` 与不支持版本；在原生与 better-sidebar 两端实测全链路。
- **阶段 5（收尾）**：双语 README 与截图、把本记录迁入 `implemented/` 并按实际落地事实改写 `## Decision` 与 `## Consequences`（移除规划性段落）。
