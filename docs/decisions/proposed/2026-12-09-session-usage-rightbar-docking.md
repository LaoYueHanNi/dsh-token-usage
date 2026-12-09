# DR: 会话用量视图在主列页签与右侧栏之间停靠

Status: proposed

## Problem

会话「用量」页签（`conversation.view`，`id: 'usage'`）占满主列：用户切到它就读不到对话，想边聊边核对 token/费用只能来回切换。DSH 的右侧栏（`rightbar` → `rightbar.session`，session 作用域）正是为此设计的并存容器：文件、终端、子代理等 tab 都在里面与对话并排。

本插件从未接入右侧栏：`src/client/index.ts` 只注册了 `main`、`conversation.view`、`conversation.composer.dock`、`conversation.input.right`、`settings.section`、`sidebar.panellist(.actions)`，没有任何 `sidebar.right.*` 注册；`package.json` 的 `dsh.client.inject` 也未声明 `ui-sidebar-right`。历史决策只覆盖左侧栏入口（[更多菜单](../implemented/2026-10-24-sidebar-more-menu-entry.md)、[常驻侧边栏](../implemented/2026-10-25-sidebar-pin-setting.md)），右侧栏从未被评估，属于漏掉的候选而非被否掉的方案。另有一条仅涉及右栏收窄时浮层定位的旧决策（[composer 浮层 body portal](../implemented/2026-12-02-composer-overlays-body-portal.md)），与本提案不同主题。

目标形态：用量视图可在「主列页签」与「右侧栏」之间停靠，同一时刻只渲染一份；缩进右栏后主列回到对话，右栏可展开回页签，关闭右栏回到对话。

## Proposal

**1. 单一停靠状态机。** 客户端插件内新增不注册进任何槽位的控制器，状态 `Dock = 'inline' | 'rail' | 'closed'`：

- `inline`：`conversation.view` 的 `usage` 页签正常渲染，右栏 tab 不存在；
- `rail`：右栏 tab 存在，主列切回 Chat 页签，页签内容不再渲染；
- `closed`：两侧都不渲染。

所有入口（页签内"缩到右栏"、右栏内"展开"、右栏关闭按钮）只调用控制器，不允许各处自行开合右栏。

**2. 复用 `UsageView`，不为 rail 新增布局分支。** `UsageViewProps` 已全部为传入式（`useSession`、`useSessions`、`useProjection`、`sessionId`、`t` 及可选回调），右栏适配器只需把宿主树里的等价来源注入进去；rail 宽度自适应，窄到视图下限时横向滚动，不新增断点、不改内容。

**3. 双宿主适配，同一时刻只注册一个。**

- 探测到 `ctx.get('betterSidebar')` 时只用它：`registerTab({ id: 'dsh-token-usage:usage', title, component, dedupeKey: () => 'usage', onClose })`，开合走 `openTab({ type })` / `closeTab`。
- 否则用原生：`ctx.inject(['sidebarRightTabs', 'sidebarRight'], …)` 等服务出现后 `sidebarRightTabs.register({ id, kind, title, guide })`，并在 keyed 槽位 `sidebar.right.pane.tab` 与 `sidebar.right.pane.tab.title` 注册 body/title；开合走 `layout.openRightbar(track, fullscreen)` 与 `sidebarRight.registerCloseHandler`。
- better-sidebar 后加载时注销原生注册并切换，避免两份。

**4. 页签切换复用宿主 `openView`。** 宿主渲染 `conversation.view` 的每个注册组件时传入 `openView(view, focus)`，其实现是 `activateView(sessionId, view)` 加 store 的 `openView` action（`store.view` 即页签选择）。因此：

- 缩进右栏时在 `UsageView` 内调 `openView('chat', …)`，主列回对话；
- `UsageView` 挂载时把 `openView` 按会话缓存到插件级，右栏"展开"时调缓存的 `openView('usage', …)` 回到页签；
- 缓存缺失（如刷新后从未挂载过）时兜底打开主列用量大屏或提示点击页签。

**5. 动效。** 两侧根节点共用 `view-transition-name: usage-screen`，在 `document.startViewTransition` 内用 `flushSync` 完成"卸载 inline、挂载 rail"（反向同理），由浏览器插值出"往右缩进 / 展开"；不支持 View Transitions 或 `prefers-reduced-motion` 时降级为淡出加宿主自身滑入。

## Alternatives considered

- **右栏承载全局用量大屏**：否决。右栏是 session 作用域（`rightbar.session`），全局趋势与项目排行放进去语义错位；需要宽度时又退化成"另一块主列"，回到离开对话的老问题。
- **两个入口并存（页签 + 右栏各一份）**：否决。同一份用量在两个渲染树同时存在，状态漂移且违背"统一不重复"的明确要求。
- **只注册 better-sidebar，或只注册原生**：否决。两个 profile 实际都在用：`web` 是原生右栏，`desktop` 装了 `dsh-better-sidebar`；只做一端会让另一端用户没有入口。
- **依赖 better-sidebar 对原生 tab 的自动接管**：否决。那是第三方插件的实现细节，版本演进即分叉；由本插件探测并只注册一个宿主更可控。
- **为 rail 写独立紧凑组件**：否决。用户已确认右栏就是同一会话用量视图、只缩窄；双组件会引入两套图表与两套取数。
- **用 `conversation.session.header.views.actions` 的 `onOpen` 做桥切页签**：未选。该槽位的 owner props 能调 `selectView`，但其渲染时机与常驻性未验证；缓存 `openView` 更直接，且不依赖额外槽位注册。
- **不做动效、直接开合**：否决。用户明确要求"往右边缩"的过渡；View Transitions 能在跨树场景给出接近共享元素的几何插值。

## Acceptance criteria

- `inline` 状态：用量页签全宽显示，右栏无用量 tab；
- 点"缩到右栏"：右栏出现用量 tab 且主列切回 Chat，页签侧不再渲染用量内容；切换过程有收缩过渡（或按降级规则）；
- 右栏点"展开"：右栏关闭、主列回到用量页签并保持筛选/时间范围状态；
- 关闭右栏 tab：回到对话，无残留用量渲染；
- better-sidebar 环境与原生环境各验证一次；旧宿主（无右栏服务）下"缩到右栏"入口整体隐藏；
- 单测覆盖：状态机互斥、双宿主只注册一个、缓存 `openView` 的降级路径；
- `node docs/decisions/check.mjs` 通过。

## Risks

- **`openView` 缓存闭包跨卸载调用**：`openView` 捕获 store actions 与 slot 查询，理论上组件卸载后仍有效，但需在阶段 1 实测；若失效，退回"打开主列大屏"兜底。
- **`viewRequest` 残留**：`openView(view, focus)` 会写入一次性焦点请求，目标视图不消费时可能残留；需确认 Chat 忽略该请求，必要时在挂载时 `completeViewRequest()`。
- **`sidebarRightTabs` 不是编目服务**：`cordis_inspect_query` 的 Client Service 目录中查不到该服务名，注册签名须以宿主 `@deepseek-ai/dsh-client-ui-sidebar-right` 源码为准，不能凭形态猜测。
- **better-sidebar 版本差异**：`registerTab`/`openTab` 在 0.33.0 上确认可用，但跨版本字段可能变化；适配层需做最小字段探测与降级。
- **宿主树内的 View Transitions**：两个渲染树分属宿主与第三方插件，`view-transition-name` 冲突、宿主既有过渡动画、`flushSync` 与并发渲染的交互都需实测。
- **刷新后缓存丢失**：右栏 tab 可能被宿主持久化恢复，而 `openView` 缓存只在内存；展开入口要有可解释的兜底，不能静默无响应。
- **右栏窄宽溢出**：按"内容不变"原则不做布局分支，接受横向滚动；需在窄宽度下检查趋势图与模型带是否出现不可读的挤压。
- **版本门槛**：原生右栏槽位与服务的可用版本需与 `engines.dsh` 对齐，必要时抬基线并同步 peer 与文档。

## Plan

- **阶段 0（验证）**：在宿主源码确认 `sidebarRightTabs.register` 与 `sidebarRight` 的完整签名；确认 `openView` 缓存闭包在组件卸载后调用有效；确认 better-sidebar 与原生 tab 在切换时不重复渲染。
- **阶段 1（better-sidebar 链路）**：`UsageView` 加"缩到右栏"按钮与 `openView('chat')`，注册 better-sidebar tab，跑通缩小/展开/关闭三向；单测覆盖状态机。
- **阶段 2（原生链路）**：同一适配层接原生 `sidebarRightTabs` + keyed 槽位 + `layout.openRightbar`，验证旧宿主隐藏入口。
- **阶段 3（互斥收口）**：统一控制器、注销/恢复 `conversation.view` 内容、关闭回对话、刷新兜底。
- **阶段 4（动效）**：View Transitions 与降级分支，验证 `prefers-reduced-motion` 与不支持版本。
- **阶段 5（收尾）**：双语 README 与截图、把本记录迁入 `implemented/` 并按实际落地事实改写 `## Decision` 与 `## Consequences`。