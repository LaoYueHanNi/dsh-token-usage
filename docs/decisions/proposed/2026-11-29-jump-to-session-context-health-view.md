# DR: 从全局异常列表直达目标会话用量页并滚动定位上下文健康卡片

Status: proposed

## Problem

在[全局上下文健康汇总](../implemented/2026-11-28-global-context-health-summary.md)的「异常会话复盘」列表中点击会话标题或右侧「查看 ↗」按钮时，预期应直接切入该会话的 `Usage`（「用量」）标签页，并自动滚动定位到单会话「上下文占用与健康」详细分析卡片。

当前插件仅能调用宿主暴露的 `UiWorkspace.openSession(target)`（仅接收 `SessionTarget`，不带目标子视图参数），导致点击后只能打开目标会话并停留在会话上次选择的视图（绝大多数情况为 `chat` 对话页），用户仍需手动点击切换「用量」标签页并向下滚动才能看到上下文体检详情。

之所以当前纯靠插件侧无法可靠实现，是因为宿主的客户端接口存在以下封装边界限制：

1. **会话打开接口不支持指定子视图**：宿主 `packages/client/ui-workspace/src/client/navigation.ts` 中的 `UiWorkspace.openSession(target)` 目前只负责切换主选中会话并打开对话面板，不接收 `view` 或 `focus` 参数。
2. **会话内切视图 API 未向跨面板调用方暴露**：宿主 `packages/client/ui-conversation/src/client/stores.ts` 与 `apply.ts` 内部已实现 `conversationStore` 的 `openView(view, focus)` 和一次性消费的 `viewRequest: { view, focus }`（目前用于会话内 `inspectCall` 跳往 `trajectory` 视图并聚焦指定工具调用），但该能力仅注入给已经挂载在 `conversation.session` 作用域内的子组件，未作为全局服务（例如 `uiConversation` 或 `uiWorkspace.openSession` 的扩展参数）暴露给插件主面板 `main` 槽位。
3. **直接修改宿主 `localStorage` 既越界且对缓存会话失效**：宿主将每个会话的视图偏好持久化在 `localStorage['dsh.conversation.<sessionId>']`，但宿主的 `RecentSessionViews` 会根据 `recentViewLimit` 将近期访问过的会话保留在内存中；绕过接口改写存储不仅违反插件与宿主的状态封装边界、随时可能随宿主升级失效，且对已在内存缓存的会话无法触发已实例化 `conversationStore` 的视图切换。

## Proposal

待宿主 `deepseek-harness` 开放跨会话指定视图切入能力后，采用“宿主传递一次性视图聚焦请求 + 插件消费滚动定位”的两端协同方案：

1. **宿主侧能力前提（需 `deepseek-harness` 支持）**：
   - 在 `UiWorkspace.openSession(target, options?)`（例如支持 `{ view?: string; focus?: string }`）或 `uiConversation` 全局服务上暴露可跨面板调用的接口，在切换目标会话时驱动对应会话 `conversationStore.openView(view, focus)` 与 `activateView(sessionId, view)`（无论目标会话是首次加载还是驻留在 `recentViewLimit` 内存缓存中均生效）。
   - 确保 `conversation.view` 注册组件（`UsageView`）能够通过标准注入 props（`viewRequest` 与 `completeViewRequest`，与 `TrajectoryView` 一致）接收并确认消费本次聚焦请求。
2. **插件侧联动实现**：
   - 全局异常会话列表与插件内 `openSession` 封装在收到跳往上下文详情的意图时，向宿主传入目标视图 `view: 'usage'` 与锚点 `focus: 'context-health'`（旧版本宿主未支持该可选参数时保持向后兼容，静默降级为仅打开会话）。
   - 单会话 `src/client/UsageView.tsx` 监听到 `viewRequest?.view === 'usage' && viewRequest.focus === 'context-health'` 时，待目标会话的 `contextHealth` 数据就绪并渲染出 `CONTEXT_HEALTH_SECTION_ID` 卡片后，自动平滑滚动至该卡片、触发一次短暂视觉高亮提示，并调用 `completeViewRequest()` 清除该一次性请求，避免用户后续切回或刷新时重复自动滚动。

## Alternatives considered

- **插件直接覆写宿主 `localStorage['dsh.conversation.<sessionId>']` 中的 `view` 字段** —— 输在破坏宿主私有持久化格式边界，且对 `recentViewLimit` 内存缓存中已存在 `EngineStoreHandle` 实例的会话无效，无法保证点击后一定能切入「用量」页，同时缺少将 `focus: 'context-health'` 语义可靠传达给目标视图并消费清理的标准机制。
- **插件自行维护全局内存态 Pending Target，等用户手动点进「用量」页后再滚动** —— 输在只能解决“滚动”，不能解决最核心的“从对话页自动切换到用量页”，用户依然需要先手动点一次「用量」标签页，割裂跳转体验；可作为未来联动改造时的兜底降级，但不能单独视为满足需求。
- **维持现状，仅打开目标会话（当前临时现状）** —— 赢在零越界与向后兼容性，作为宿主开放能力前的合理权衡，因此本需求暂记为 `proposed` 等待宿主接口就绪。

## Acceptance criteria

- 宿主 `deepseek-harness` 已提供可从 `main` 面板安全切换目标会话内 `conversation.view`（包含内存缓存命中场景）及透传 `viewRequest` / `completeViewRequest` 的正式接口。
- 在「上下文体检」异常会话复盘列表点击某会话标题或「查看 ↗」后，自动跳转至该会话并直接激活其「用量」标签页（无需手动切换），待数据就绪后页面自动滚动定位并短暂高亮「上下文占用与健康」卡片。
- `UsageView` 调用 `completeViewRequest()` 完成消费后，后续再次切出并切回该会话不会重复触发滚动。
- 运行在未提供新宿主接口的旧版宿主上时，点击仍可正常调用 `openSession(id)` 打开目标会话且无控制台报错。

## Risks

- **跨仓库依赖与版本基线抬升**：正式落地需要宿主仓库先行发版并在本插件 `package.json` 对齐对应宿主 peer 依赖基线；在基线抬升前必须保留对旧宿主 `openSession(id)` 的兼容降级分支。
- **异步渲染时机竞态**：进入目标会话的「用量」页时，`UsageSummary`（含 `contextHealth`）通过 `/token-usage/stats` 异步拉取；若在数据未到达、卡片尚未挂载前过早消费 `completeViewRequest()`，会导致滚动定位丢失，需保证仅在卡片 DOM 实际挂出后才消费请求并在会话切换/卸载时清理挂起副作用。
