# DR: Composer 浮层与无局部覆盖的 Tooltip 统一启用 body portal

Status: implemented

## Problem

在修复 `QuotaButton` 的 hover 提示 body portal（消除其悬停闪烁）后，排查全仓客户端浮层仍发现三处同类包含块与层叠上下文隐患：

1. **嵌套在 composer 面板内的非 portal Tooltip**：`CostPill` 挂在 `conversation.composer.dock`（位于带 `will-change: transform` 的 `composerSeat` 内），且其点击面板 `.panel` 自身声明了 `backdrop-filter: var(--dsw-menu-backdrop-filter)`，两者都会为后代 `position: fixed` 元素建立包含块。面板内渲染的 `ModelAssociationBadge`（`src/client/PricingAssociations.tsx`）未启用 `portal`，悬停问号图标时气泡会按视口坐标相对 `.panel` 错位飞出，并撑宽 `[data-conversation-scroll]`。
2. **composer 内两个点击面板仍留在 `composerSeat` 中**：`QuotaButton` 与 `CostPill` 的点击面板采用 `position: absolute`，水平偏移按 `window.innerWidth - 16` 夹紧却未感知右侧栏收窄后的 `[data-conversation-scroll]` 右边缘；同时 `composerSeat` 的 `z-index: 9` 锁死了内部层叠上下文，面板内的 `z-index: 100` / `30` 无法突破，且 `CostPill` 缺少垂直空间夹紧与上下翻转，两处还重复维护着相似的定位与外部点击关闭代码。
3. **列表区无局部覆写的非 portal Tooltip**：`RequestPool` 中的 7 处 `<Tooltip>` 位于可滚动面板/表格内，均不依赖局部 `:global([role="tooltip"])` 样式覆盖，保持 `portal={false}` 会在未来父容器引入 `contain`/`transform` 时暴露同样的包含块风险。

## Decision

1. **抽取共用 hook `useComposerPortalPanel`（`src/client/use-composer-portal-panel.ts`）**：统一托管 `QuotaButton` 与 `CostPill` 点击面板的视口固定定位（以触发器水平居中并按 16px 视口边距夹紧，按最紧纵向裁剪祖先动态决定向上/向下展开与 `maxHeight`，在 `useLayoutEffect` 首帧同步测量并监听 `resize` 与忽略面板内部滚动、rAF 合并的捕获阶段 `scroll`）、外部点击（同时豁免 `anchorRef` 与 `panelRef`）与顶层 Escape 栈关闭（接入 [统一公共浮层定位、Portal 与交互生命周期机制](./2026-12-14-shared-floating-overlay-lifecycle.md)），并通过 `useColorSchemeMirror(panelRef, open)` 将宿主 `color-scheme` 同步镜像至脱离原 DOM 子树的 portal 面板。
2. **两个 composer 点击面板统一迁至 `document.body` portal**：`QuotaButton` 与 `CostPill` 的 `.panel` 通过 `createPortal(..., document.body)` 渲染，CSS 改为 `position: fixed; z-index: 1100`（与宿主 `ContextMeter` 面板对齐），`CostPill.module.css` 同步补齐 `box-sizing: border-box`、`max-width`、`max-height` 与 `overflow-y: auto`。
3. **补齐 `Tooltip` body portal**：
   - `PricingAssociations.tsx` 的 `ModelAssociationBadge` 启用 `portal` 与 `maxWidth={360}`，移除 `PricingAssociations.module.css` 中依赖非 portal 兄弟节点的 `:global([role="tooltip"])` 规则。
   - `RequestPool.tsx` 的 7 处 `<Tooltip>` 全部启用 `portal`。
4. **明确不迁移的边界**：`StatCard` 与 `UsageRows` 中的 `<Tooltip>` 位于非 composer 页面，且刻意依赖局部 `:global([role="tooltip"])` 覆写 `white-space: pre` 与 12px 紧凑排版；`DateRangePicker` 与 `MenuSelect` 仅位于筛选栏内且无 `will-change`/`backdrop-filter` 祖先。四者本次保持现状。
5. **测试隔离**：新增最小 `vitest.config.ts` 排除 `.dsh/**`，避免仓库内检出的 git worktree 导致 `pnpm test` 重复执行旧测试套件。

2026-12-15 更新：`ModelAssociationBadge`、`RequestPool` 的 7 处提示，以及 `StatCard` / `UsageRows` / `ContextHealthCard` / `QuotaButton` 的剩余宿主 `Tooltip` 已统一迁至插件共享的 `HoverHint`（`src/client/HoverHint.tsx`，复用 `useFloatingOverlay` 生命周期，统一 body portal 与原生 `<dialog>` 内挂载）。`StatCard.module.css` 与 `UsageRows.module.css` 中为宿主气泡编写的局部 `:global([role="tooltip"])` 覆写已随之移除；上述“保持现状”的边界仅适用于当时版本。

## Alternatives considered

- **仅为 `QuotaButton` 与 `CostPill` 面板改按 `[data-conversation-scroll]` 右缘夹紧而继续保留 `position: absolute`**：在右侧栏打开且对话列较窄时，320px 面板可能被挤压左移甚至遮挡触发器，且仍受限于 `composerSeat` 的 `z-index: 9` 层叠上下文，也与宿主 `ContextMeter` 已采用的 body portal 范式背离。
- **直接使用宿主 `ui-primitives` 的 `useAnchoredPosition`**：宿主该 hook 仅支持 `start`/`end` 边缘对齐，不支持按钮居中对齐，且不会沿纵向裁剪祖先计算 `maxHeight`；自建 120 行轻量 hook 可同时保留居中对齐、裁剪祖先 `maxHeight`、上下翻转与 `color-scheme` 镜像。
- **一并将 `StatCard` / `UsageRows` 的 `<Tooltip>` 改为 `portal`**：会导致两处依赖兄弟节点选择器的 `white-space: pre` 与 12px 排版静默失效，在宿主 `Tooltip` 支持 `bubbleClassName` 前得不偿失。

## Consequences

- **收益**：彻底消除 composer 内所有浮层（Tooltip 与点击面板）受 `will-change: transform`、`backdrop-filter`、`z-index: 9` 与 `[data-conversation-scroll]` 横向滚动条影响的风险；`QuotaButton` 与 `CostPill` 消除约 80 行重复的定位与监听代码，且 `CostPill` 补齐了窄屏/矮屏下的垂直翻转与滚动能力；`RequestPool` 7 处提示免疫后续容器包含块变化。
- **代价与约束**：`ModelAssociationBadge` 的提示改为遵循宿主 `Tooltip` 的默认字号（13px）与进场动画，换取跨容器绝对安全；所有挂载到 composer 的新点击面板应继续复用 `useComposerPortalPanel`，避免再次引入 `position: absolute` 或遗漏 `color-scheme` 镜像。
