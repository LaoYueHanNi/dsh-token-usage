# DR: 配额按钮的 hover 提示必须 portal 到 body

Status: implemented

## Problem

输入栏配额按钮的 hover 提示未启用宿主 Tooltip 的 body portal，气泡作为按钮的兄弟节点直接渲染在 composer 的控件行内。正常会话（`data-phase=active`）下，`composerSeat` 同时带有 `position: sticky; bottom: 0` 与 `will-change: transform`，后者会使其成为 `position: fixed` 后代的包含块。气泡虽按视口坐标计算 `left/top`，实际却相对 `composerSeat` 的内边距盒定位，最终严重偏移至 `[data-conversation-scroll]` 内部的右下方。由于会话滚动容器只声明了 `overflow-y: auto`，按 CSS 规范，`overflow-x` 的计算值会同步变为 `auto`，横向溢出随即触发横向滚动条。

横向滚动条会占据底部高度，压缩滚动容器的内容盒高度（默认滚动条约 15px，上游在 125% 缩放下测得 4px），进而导致 `position: sticky` 的输入区整体上移。28×28 的按钮随之脱离指针下方并触发 `pointerout`，气泡卸载、滚动条消失、输入区回落，指针再次命中按钮并在 200ms 后重新弹出气泡，由此形成反复震荡的悬停回环。指针停留在按钮上半部还是下半部决定了该回环是否被打断，因此表现为“概率性”复现。当右侧栏打开时，对话列收窄，气泡相对滚动容器更靠右，滚动条会稳定出现；而 host-matched 的 Command Code 采用 `别名 · Command Code` 拼接显示名，文案更宽，溢出量进一步放大。上游 Discussion #11642 记录了相同的机制与测量数据（`clientHeight` 634→630、`scrollHeight` +542）。

使用独立 headless Chrome 探针加载安装包中的同批 CSS 规则，可稳定复现该包含块错位：在带有 `will-change: transform` 的贴底 seat 内放置 `position: fixed; left: 1180px; top: 670px` 的气泡后，滚动容器的 `scrollWidth` 从 625 增至 1430、`clientHeight` 从 400 降至 385；将同一气泡改挂至 `document.body` 后，`scrollWidth` 保持 625、`clientHeight` 保持 400。

## Decision

在 `src/client/QuotaButton.tsx` 中为配额按钮的 hover 提示启用 `portal`。宿主 Tooltip 的 `portal` 模式会通过 `createPortal` 将气泡挂载至 `document.body`：包含块回归视口，气泡保持 `position: fixed` 与 `pointer-events: none`，按 12px 视口边距夹紧，并在自身尺寸变化时自动重算位置。这既不会扩大对话滚动容器的滚动区域，也不会拦截指针事件。宿主的 composer 按钮（命令、停止、发送、ContextMeter）以及本仓库的 `ContextHealthCard` 均已采用该模式。

其余悬停行为保持不变：200ms 延迟、`side="top"`、面板打开时 `disabled`、`aria-label` 及 `triggerTip`（`providerName · 剩余量`）。点击面板的定位与关闭逻辑维持原样。

## Alternatives considered

- **自建 `createPortal(…, document.body)` 悬停气泡**：宿主 Tooltip 已完整实现这套能力（body portal、fixed、pointer-events: none、视口夹紧、尺寸变化重算）。自建不仅需要重复维护计时、测量与无障碍接线，还容易与宿主样式产生漂移。
- **将 `side` 改为 `left`**：错位根因在于包含块而非朝向；改换方向只会将溢出转移至另一侧，在窄视口下仍会撑出滚动容器。
- **缩短 hover 文案（去掉家族名）**：会重新引入“别名不得冒名家族配额”的问题（见 [host 命中的自定义路由显示名](2026-08-26-quota-host-matched-display-name.md)），且文案长度并非根因——只要气泡仍排布在滚动容器内，任何宽度都会导致溢出。
- **在宿主侧为 `[data-conversation-scroll]` 增加 `overflow-x: hidden`**：属于侵入宿主全局布局，可能误裁其他合法的横向内容；此类全局调整应由宿主侧自主决策发布。
- **同步将点击面板改为 body portal**：点击面板的外部点击关闭依赖 `rootRef` 的包含关系，居中测量与既有测试也均基于 `absolute` 行为，改动面大；且点击态不会触发悬停回环，留作后续按需处理。

## Consequences

- **收益**：彻底消除横向溢出与悬停回环，气泡在任意侧栏与视口组合下都能按视口夹紧并稳定显示在按钮上方；同时气泡移出了控件行的 `MutationObserver` 观察范围，减少了一处与布局观察器的交互。
- **代价与依赖**：右侧栏打开时，层级为 1100 的气泡可能会短暂遮挡侧栏边缘的一小块区域（与宿主所有 composer 提示表现一致，指针移开即消失）。插件开始依赖 Tooltip 的 `portal` 能力，最低基线 `dsh 0.2.1-rc.3` 已包含该支持。
- **已知相邻风险（已收口）**：点击面板及 `CostPill` 内浮层的同源包含块与层叠问题已由 [DR: Composer 浮层与无局部覆盖的 Tooltip 统一启用 body portal](2026-12-02-composer-overlays-body-portal.md) 统一迁至 body portal + `fixed` 定位收口。
