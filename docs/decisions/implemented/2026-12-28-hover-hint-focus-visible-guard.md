# DR: HoverHint 仅在键盘导航聚焦（:focus-visible）时响应 focus 弹出

Status: implemented

## Problem

在原生 `<dialog>.showModal()` 弹窗中（如 `PricingDialog`），浏览器打开弹窗时规范要求自动将焦点落到弹窗内第一个可聚焦元素上。当标题右侧的 `?` 说明徽标（`tabIndex={0}`）排在关闭按钮 `✕` 之前时，弹窗刚打开就会自动触发其 `onFocus` 事件，导致 [HoverHint.tsx](../../../src/client/HoverHint.tsx) 立即弹出遮挡内容的解释气泡——看起来就像“一打开弹窗就默认 hover”，且同构问题在所有把 `?` `HoverHint` 放在弹窗顶部且靠前的页面中都会反复出现。

## Decision

1. **根因治本（[HoverHint.tsx](../../../src/client/HoverHint.tsx)）**：
   - `HoverHint` 的 `onFocus` 处理器统一检查 `el.matches(':focus-visible')`（不支持该选择器的测试环境安全回退为 `true`），仅在真正的键盘导航聚焦时才打开提示气泡；弹窗 `showModal()` 初始自动聚焦、程序调用 `.focus()` 或非键盘聚焦一律不弹出。
   - 新增/更新任何弹窗时，无需再依赖手工调整 DOM 顺序来规避“开窗默认弹气泡”问题。
2. **弹窗焦点默认落点（[PricingDialog.tsx](../../../src/client/PricingDialog.tsx)）**：
   - 弹窗关闭按钮 `✕` 添加 `autoFocus`，让打开弹窗时的初始焦点干净落在关闭操作而非标题旁的 `?` 徽标上。
3. **截断提示守卫（同模块约定）**：
   - 对于用于展示超长截断文本的 `HoverHint`（如 `UsageRows` 中的模型名与渠道子行），统一启用 `onlyWhenTruncated`（检查 `scrollWidth > clientWidth`），完整展示的名称保持安静不打扰。

## Alternatives considered

- **仅在 `PricingDialog` 的关闭按钮加 `autoFocus` 或把 `?` 的 `tabIndex={0}` 去掉** —— 只改 `PricingDialog` 治标不治本，下次在其他弹窗里放 `?` `HoverHint` 仍会复发；去掉 `tabIndex={0}` 则会破坏键盘用户的无障碍可达性。
- **在 `HoverHint` 里加延迟定时器（如 300ms）防误弹** —— 会拖慢正常鼠标悬停时的响应速度，且弹窗打开超过 300ms 后焦点还在 `?` 上，气泡仍会冒出来。

## Consequences

- 代价：`HoverHint` 的 `onFocus` 在程序聚焦时不弹出（但在不支持 `:focus-visible` 语法的环境中仍保留 `catch` 回退为 `true`；当前 `jsdom` 已支持该选择器且对 `fireEvent.focus()` 返回 `false`，因此断言键盘聚焦弹出的单测需显式模拟 `:focus-visible`）。
- 换来：全插件所有弹窗与页面从根源上杜绝“打开即默认弹 `HoverHint`”，同时保留完整的鼠标悬停即时反馈与键盘 `Tab` 导航无障碍支持。
