# DR: 四桶占比条冻结行高并让「费用模式」标记带宽度过渡

Status: implemented

## Problem

`UsageView` 顶部总览带右侧 `TokenMixCard` 的上行是「四色堆叠占比条 + 右侧槽位」。切到费用模式时槽位出现「费用模式」静音标记（有隐藏桶时则是「重置」按钮），实机录屏下每次切换都有两处跳变：

1. 标记文字的行盒约 12.4px，比 6px 的占比条高，行高被内容撑高；卡片内容是 `justify-content: center`，于是下排四个可点击的桶芯片整体下移约 3px，正好从指针下跑掉。
2. 标记 `flex-shrink: 0` 而条是 `flex: 1 1 auto`，条宽在一帧内从 226px 缩到 178px（右端瞬间左移约 21%），文字直接闪现。段上的 `transition: width` 救不了——变的是容器宽度，不是段的百分比。

## Decision

> [!NOTE]
> 本决策中的「费用模式下常态禁用 `TokenMixCard` 并显示费用模式标记」行为已于 2026-12-04 由 [DR: 费用模式下四桶占比与趋势图按费用分桶并保持可筛选](../implemented/2026-12-04-token-mix-cost-mode-bucket-split.md) 部分取代；本决策保留的行高冻结、`tokenMixSlot` 过渡动画及老 payload 缺少 `bucketCosts` 时的禁用回退态继续生效。

- `.tokenMixBarRow` 冻结为 `height: 12px`，标记与「重置」自身 `line-height: 12px`；占比条仍是 6px 垂直居中。卡片内容高度因此恒等于左侧 KPI 卡的 48px，整条总览带不会被撑高。
- 槽位改为始终挂载的 `.tokenMixSlot`，由 `data-token-mix-slot="open|closed"` 切换：`max-width: 0 → 8em` 加 `opacity: 0 → 1`，`visibility` 延迟到过渡结束再隐藏（收起后不可聚焦、不进无障碍树）。目前当有隐藏桶（显示「重置」）或老 payload 缺省 `bucketCosts` 回退禁用态（显示「费用模式」）时槽位展开；条是 `flex: 1`，随槽位展开平滑让出宽度，段按百分比等比缩放。
- 8px 间距从行 `gap` 移到槽位内元素的 `margin-left`，外加 4px 给「重置」的 `focus-visible` 描边留位；收起时槽位占宽为 0，条仍铺满整行。
- `prefers-reduced-motion: reduce` 下关闭过渡。

## Alternatives considered

- **把占比条本身加高到约 12px** —— 同样能冻结行高，但条会永久粗一倍，与 [超薄单行总览带](2026-12-03-usage-view-bento-kpi-and-token-mix.md) 的既定密度相冲突；冻结行高即可，条保持 6px。
- **把标记绝对定位叠在条的右端** —— 既不用动画也不跳动，但会遮住条尾部的比例信息，与「条往内缩」的可读性诉求相反。
- **用 WAAPI 直接 animate 条的 `width`（仓库 `cost-inflate-motion.ts` 有现成范式）** —— flex 项上 animate `width` 会被 `flex-shrink` 重新分配，起止帧不精确；纯 CSS 过渡更稳。
- **用 `grid-template-columns: 0fr → 1fr` 代替 `max-width` 上限** —— 不需要魔法数字，但依赖 `fr` 插值，在嵌入式宿主里的确定性不如 `max-width`。

## Consequences

- 代价：槽位里的「费用模式」回退文案常驻 DOM（收起时 `visibility: hidden`，不进无障碍树也不可聚焦）；`max-width: 8em` 是上限值，新增语言文案时须确认不超过它（实测中文 54px、英文约 60px）。
- 换来：在切换「重置」按钮或老 payload 费用模式回退态时，条宽平滑内缩、下排桶芯片不再位移；卡片外框与下方趋势面板保持高度稳定。
