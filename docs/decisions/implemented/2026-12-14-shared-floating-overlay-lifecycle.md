# DR: 统一公共浮层定位、Portal 与交互生命周期机制

Status: implemented

## Problem

客户端的简短说明（`FailureHint`）、可固定解释卡（`PeakCostPillInner`、`CompactionTriggerLabel`）与点击详情卡（`ShiftDetailPopover`、`DetailPopover`、`AdvisoryDetailPopover`）此前各自复制了近百行定位计算、rAF 重排、滚动/resize 与键盘监听逻辑，暴露出多类不一致与隐患：

1. 除 `FailureHint` 外，其余浮层全部硬编码 `document.body` Portal，位于原生模态 `<dialog>` 内时会被 top-layer 遮挡，且未补偿带 `transform`/`filter` 包含块的坐标偏移。
2. `CompactionTriggerLabel`、`ShiftDetailPopover`、`DetailPopover` 与 `AdvisoryDetailPopover` 缺少 `useColorSchemeMirror`，暗色模式下 `light-dark(...)` 与滚动条脱离宿主主题。
3. `Escape` 监听分散在 `document`/`window` 且未隔离传播，按下 `Esc` 时可能同时关闭多个浮层或误关宿主设置页；点击详情卡关闭后未将键盘焦点恢复到触发按钮；`PeakCostPillInner` 缺少超高限高与内部滚动。

## Decision

将浮层基础设施拆为纯定位模块与公共生命周期 Hook，同时保留各类浮层自身的触发方式与交互语义：

- **纯定位与包含块补偿（`src/client/overlay-position.ts`）**：`computeFloatingPosition` 根据锚点矩形、面板尺寸、视口、首选方向（`top`/`bottom`）、水平对齐（`center`/`start`）与限高选项计算固定坐标——首选方向可容纳时沿用，否则翻转至空间更大的一侧；水平夹紧在视口边距内；可交互卡片在空间受限时动态收敛 `maxHeight` 以启用内部滚动。`resolvePortalContainer` 优先挂载到 `anchor.closest('dialog')`，否则回退 `document.body`；`getFixedContainingBlockOffset` 检测带 `transform`/`perspective`/`filter`/`contain` 等包含块的偏移并扣减。
- **公共生命周期与顶层 Esc 栈（`src/client/use-floating-overlay.ts`）**：
  - `registerOverlayEscape` 在 `window` 捕获阶段维护模块级 LIFO 栈，每次 `Escape` 仅关闭最上层浮层并阻止传播，避免误关底层宿主设置页；若上层覆盖了原生 `dialog[open]` 且浮层不在其内，则放行给该模态对话框处理。
  - `useFloatingOverlay` 统一接入 `useColorSchemeMirror`、rAF 合并的 `resize`/`ResizeObserver`/外部 `scroll` 重排，并严格忽略面板内部滚动。通过 `onOutsideScroll: 'close' | 'reposition'`、`dismissOnOutsidePointer` 与 `restoreFocusOnDismiss` 保留不同交互语义：简短说明保持 hover/focus 与外部滚动关闭，可固定解释卡保留 140ms 移入防抖与点击钉选，三类点击详情卡在按 Esc 或点关闭按钮后恢复焦点至触发锚点。
- **保留专用组件边界**：`useComposerPortalPanel`（输入栏纵向裁剪约束）、`useDropdownClamp`（下拉原地水平夹紧）与原生 `<dialog>`（模态焦点管理）维持原有职责；仅让 `useComposerPortalPanel` 复用 `registerOverlayEscape` 并忽略面板内部滚动的 rAF 重排，不改变其 `resize` 同步测量与输入区尺寸契约。
- **2026-12-15 补充**：新增通用 `HoverHint`（`src/client/HoverHint.tsx`）承载紧凑说明类的悬停/聚焦提示——请求池缓存、模型、峰时与流式估算说明，运行开销 pill，未归属供应商原因，占空间工具目标摘要，模型关联角标与配额按钮提示共 12 处。它复用 `useFloatingOverlay` 的 portal、方向翻转、顶层 Esc 与外部滚动关闭生命周期，clone 触发元素保留既有布局与处理器，并以统一圆角卡片（中性/琥珀/错误色强调）替代宿主 `Tooltip`；触发详情见 [定价关联提示](./2026-10-10-pricing-association-entrypoints.md) 与 [Composer 浮层 body portal](./2026-12-02-composer-overlays-body-portal.md) 的 2026-12-15 更新。

## Alternatives considered

- **用单一泛型 `<Popover>` 组件强行统一所有触发方式与 ARIA 角色** —— 简短说明（`role="tooltip"` + `aria-describedby`）、可固定解释卡（hover + click 钉选）与详情卡（`role="dialog"` + 操作按钮）的控件语义和视觉结构差异明显，强行合一会引入大量条件分支与无障碍退化。输。
- **直接复用 `useComposerPortalPanel` 替代全站浮层** —— `useComposerPortalPanel` 专攻输入栏内沿 `overflow-y` 祖先裁剪和固定宽度布局，不适配左对齐详情卡、优先向下的解释卡及滚动即关的短提示。输。

## Consequences

- 代价：浮层逻辑集中至 `overlay-position.ts` 与 `use-floating-overlay.ts`，模块级 Esc 栈依赖组件正常卸载清理。
- 换来：删除约 300 行跨组件重复定位与事件样板代码；所有浮层自动具备 `<dialog>` top-layer 兼容、暗色主题同步、顶层单次 Esc 隔离与超高可滚动能力，并通过 `tests/floating-overlay.client.spec.tsx` 固定几何边界与键盘行为。
- 相关决策：[Composer 浮层 body portal](./2026-12-02-composer-overlays-body-portal.md)、[DSH 0.3 兼容与钉选交互](./2026-12-13-dsh-0-3-deepseek-auth-labels-image-tokens-and-nav.md)。
