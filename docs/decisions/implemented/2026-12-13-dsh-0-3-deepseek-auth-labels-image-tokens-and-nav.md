# DR: 适配 DSH 0.3.0-rc.1：Cordis 4.2 / React 19、deepseekAuth、提供方标签、pi-ai 1.9 图片估算与插件页跳转

Status: implemented

## Problem

在将开发基线对齐到 DSH `0.3.0-rc.1`（Cordis 4.2.0、React 19.3、`@earendil-works/pi-ai` 1.9.0）的深度排查中，发现五处兼容缺口：

1. **Cordis 4.2.0 / React 19 类型对齐滞后**：`devDependencies` 仍停留在 Cordis 4.0.4 与 React 18；升至 React 19 (`@types/react` 19.3) 后暴露 [src/client/DashboardCards.tsx](../../../src/client/DashboardCards.tsx) 中 `overheadCardRef: RefObject<HTMLDivElement>` 未显式包含 `| null` 的类型错误。
2. **DeepSeek 鉴权与提供方标签未对齐 0.3**：上游 `0.3.0-rc.1` 引入 `ctx.deepseekAuth` 统一管理 DeepSeek API Key 与账号请求鉴权，并将 `deepseek-official` 与 `deepseek-account` 的官方显示名统一为「DeepSeek API」与「DeepSeek 账号 / DeepSeek Account」；本插件此前未接入 `ctx.deepseekAuth`，且仍在配额层回退为旧标签 `'DeepSeek ApiKey'`、在中文界面直出英文 `'DeepSeek Account'`、对历史 `providers.json` 中遗留的 `'DeepSeek'` 未归一化。
3. **`pi-ai 1.9.0` 图片 Token 估算偏差**：上游 `llm-pi-ai` 1.9.0 通过 `estimateTextAndImageContentTokens` 对保留图片按固定视觉 token（`1372`，与 base64 字节长度无关）计费、已卸载图片计 `0`。本插件 [src/context-composition.ts](../../../src/context-composition.ts) 的启发式估算此前对内容块统一 `JSON.stringify`，含内联 base64 的图片块会导致估算值与节点权重严重膨胀。
4. **设置弹窗内跳转至独立「插件」页未关闭弹窗**：在 0.3.0-rc.1 中 `pluginNavigation.openBundle('@laoyuehanni/dsh-token-usage')` 只切换底层主面板到 `plugins` 而不关闭上层 Settings 模态窗；[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx) 的 `handleOpenPluginSettings` 未在 `variant !== 'page'` 时调用 `close?.()`，导致设置弹窗继续遮挡已打开的插件详情页。
5. **宿主已修复兜底代码的清理评估**：核查确认本插件不存在金额 `$` 的临时 LaTeX 转义、不存在侧栏截断兜底浮层，且自定义可钉选悬浮卡（`PeakCostPillInner`、`TriggerFormulaLabel`）与 `Tooltip portal` / `UsageDock` DOM 回退仍需因 `engines.dsh: >=0.2.1-rc.3` 双代兼容下限与钉选交互语义保留。

## Decision

1. **升级开发依赖至 Cordis 4.2.0 / React 19.3，保持运行时下限不变**：`devDependencies` 升级 `@deepseek-ai/cordis@^4.2.0`、`@deepseek-ai/cordis-plugin-loader@^1.2.0`、`@deepseek-ai/schemastery@^3.20.0`、`react@^19.3.1`、`react-dom@^19.3.1`、`@types/react@^19.3.0`；`engines.dsh` 与 `peerDependencies` 继续守住 `0.2.1-rc.3` 下限。将 `DashboardCards.tsx` 的 `overheadCardRef` 放宽为 `RefObject<HTMLDivElement | null>`，同时兼容 React 18 与 React 19。
2. **可选桥接 `ctx.deepseekAuth` 并统一 DeepSeek 提供方标签**：
   - 在 [src/quota/plugin.ts](../../../src/quota/plugin.ts) 通过可选 `ctx.inject(['deepseekAuth'], ...)` 优先为 `deepseek-official` 调用 `deepseekAuth.authorize({ consumer: 'token-usage-quota', accepts: ['api-key'], billing: 'api-key', route: 'deepseek-official', destination: { path: '/user/balance' } })`；`deepseek-account` 继续使用 `ctx.deepseekAccount.getBalance`（上游 0.3 保留）。旧宿主或未解析时回退至既有 `settings`/`credentials`/`env` 链。
   - [src/provider-label.ts](../../../src/provider-label.ts) 集中维护按路由匹配的旧名和默认名。`deepseek-official` 的空值、`DeepSeek`、`DeepSeek ApiKey` 归一为 `DeepSeek API`，`deepseek-account` 的空值和 `DeepSeek` 归一为 `DeepSeek Account`。两条路由保留自定义名和路由键，历史名称在读取时处理。
   - Agent 和两种语言的 CSV 由 `providerLabel` 取得规范名称。[客户端格式化](../../../src/client/format.ts) 将账号路由的规范名称显示为当前语言的「DeepSeek 账号」或「DeepSeek Account」。[配额服务](../../../src/quota/quota-service.ts) 同样调用共享函数，同时保留按主机命中的「别名 · 适配器家族名」以及官方 API 路由旧名或缺名时直接显示 `DeepSeek API` 的回退。
3. **对齐 `pi-ai 1.9.0` 固定视觉 Token 估算**：在 [src/context-composition.ts](../../../src/context-composition.ts) 导出 `PI_AI_IMAGE_VISUAL_TOKENS = 1372`，使 `estimateHeuristicTokens` 识别 `type: 'image' | 'image_url'` 块（已 `offloaded: true` 计 `0`，否则计 `1372` 固定视觉 token），不再序列化 base64 数据；非图片数组路径保持原有行为不变。
4. **修复设置弹窗内跳转至插件页的路径**：[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx) 的 `handleOpenPluginSettings` 在调用 `openPluginSettings()` 后，仅当 `variant !== 'page'`（即位于 Settings 模态窗内）时调用 `close?.()` 关闭设置窗；主面板 `variant === 'page'` 下不调用 `close`（其指向 `selectPanel(null)`），避免覆盖刚切换的 `plugins` 面板。

## Alternatives considered

- **各入口独立判定旧名** —— 配额响应、客户端和导出需要同步维护同一组历史名称，容易遗漏其中一个入口。
- **直接移除 `QuotaButton` 的 `<Tooltip portal>` 或 `UsageDock` 的 DOM 回退**：`engines.dsh` 仍支持 `0.2.1-rc.3` 宿主，且 `0.3.0-rc.1` 的 `openView` 仍要求目标视图声明 `accepts`，现阶段移除会破坏 0.2.x 或 0.3.0-rc.1 的标签切换；留待未来抬高 `engines.dsh` 下限后集中清理。
- **把自定义 `PeakCostPillInner` / `TriggerFormulaLabel` 改写为宿主 `HoverCard`**：两者均承担“点击钉选 + 鼠标移入卡片交互”语义，宿主 `HoverCard` 在点击锚点时会主动关闭且不支持钉选，不能直接替代。
- **在 `handleOpenPluginSettings` 中无条件调用 `close?.()`**：在 `UsagePanelPage`（`variant === 'page'`）上 `close` 绑定为 `selectPanel(null)`，无条件调用会把刚刚切开的 `plugins` 面板立刻关回对话页，故必须按 `variant !== 'page'` 门控。

## Consequences

- **所得**：插件在 Cordis 4.2.0 + React 19 + DSH 0.3.0-rc.1 下通过全部类型检查、构建与测试；DeepSeek API / DeepSeek 账号的鉴权与双语标签与宿主完全一致；多模态会话的上下文占比与启发式估算不再被 base64 扭曲；从设置弹窗进入插件配置页不再被遮挡。
- **代价**：保留了 `ctx.deepseekAuth` 到 `credentials`/`env` 的双路径回退，直至未来放弃 0.2.x 兼容下限。
