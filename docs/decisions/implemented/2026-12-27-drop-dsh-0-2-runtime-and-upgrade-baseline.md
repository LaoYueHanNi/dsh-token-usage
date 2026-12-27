# DR: 废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1

Status: implemented

## Problem

DeepSeek Harness `0.4.0` 已进入 `0.4.0-rc.1` 候选发布阶段（`v0.4.0-alpha.3` 同时要求将 `MessageSourceMap` 声明合并迁移至 `@deepseek-ai/dsh-llm/types`）。继续维护 `0.2.1-rc.3` / `0.3.x` / `0.4.x` 跨三代兼容带来三项直接成本：

1. **客户端与后端 0.2.x 运行时垫片堆积**：[src/client/index.ts](../../../src/client/index.ts) 长期保留缺失 `SyncedConfig` 时的 `configForms` 只读回退、`conversation.view` 为 `0.2.x` `inject` 与字符串 `focus` 保留的宽松 `as unknown` 注册包装以及 `pluginNavigation` 缺失回退；[src/client/UsageRailView.tsx](../../../src/client/UsageRailView.tsx) 保留 `legacyCurrent` 回退；[src/budget-guard.ts](../../../src/budget-guard.ts) 保留 `new LlmError(text, code as never)` 路径；[src/route-admission.ts](../../../src/route-admission.ts) 保留 `0.2.2` 无宿主默认路由鉴权时的 `connection.admit` 二次鉴权逻辑；[src/index.ts](../../../src/index.ts) 保留无 `turnBoundaryOf` 时调用 `@deprecated session.snapshotEvents()` 的启动扫描分支。
2. **三代 CI 矩阵与冷却负担**：[ci.yml](../../../.github/workflows/ci.yml) 的 `0.2.1-rc.3` leg 需要额外维护旧版 React/Cordis 解析与过时兼容测试。
3. **`0.4.0-alpha.3` 类型声明合并变化**：[coordinator.ts](../../../src/context-health/coordinator.ts) 原有的 `declare module '@deepseek-ai/dsh-llm'` 在宿主将 `MessageSourceMap` 合并点迁至 `@deepseek-ai/dsh-llm/types` 后可能被 TypeScript 静默丢弃；需同步验证 `@deepseek-ai/dsh-llm/types` 在 `0.3.0-rc.4` 与 `0.4.0-rc.1` 双版本下均可正常合并。

## Decision

1. **抬升运行时兼容下限至 `0.3.0-rc.4`，保持 0.3.x + 0.4.x 双代覆盖**：
   - [package.json](../../../package.json) 的 `engines.dsh` 由 `>=0.2.1-rc.3` 抬升至 `>=0.3.0-rc.4`（同步更新中英文 README 徽章与 `docs/DETAIL*.md`）。
   - `peerDependencies` 中 4 个 `@deepseek-ai/dsh-*` 移除 `0.2.1-rc.3` / `0.2.2` / `0.2.3` 三段区间，收敛为两段预发布区间 `>=0.3.0-rc.4 <0.4.0-0 || >=0.4.0-0 <0.5.0-0`（在 pnpm/npm plain semver `includePrerelease: false` 下分别匹配 `[0, 3, 0]` 与 `[0, 4, 0]` 预发布版本，覆盖 `0.3.0-rc.4`、`0.3.0-rc.5` 与 `0.4.0-rc.1+`），`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` peer 下限分别收紧为 `^4.2.1` 与 `^3.20.1`。
2. **开发基线升至 `0.4.0-rc.1`，CI 收敛为双版本矩阵**：
   - `devDependencies` 中全部 `@deepseek-ai/dsh-*` 升级并锁死至 `0.4.0-rc.1`，同步更新 `@deepseek-ai/cordis`（`^4.3.0`）、`@deepseek-ai/cordis-plugin-loader`（`^1.3.0`）与 `@deepseek-ai/schemastery`（`^3.21.0`）。
   - [.github/workflows/ci.yml](../../../.github/workflows/ci.yml) 移除 `0.2.1-rc.3` leg，收敛为 `0.3.0-rc.4`（下限，`frozen: false` 重新解析）与 `0.4.0-rc.1`（当前开发基线，`frozen: true`）两档。
3. **迁移 `MessageSourceMap` 声明合并至 `@deepseek-ai/dsh-llm/types`**：
   - [coordinator.ts](../../../src/context-health/coordinator.ts) 改为 `import type {} from '@deepseek-ai/dsh-llm/types'` 与 `declare module '@deepseek-ai/dsh-llm/types'`；经验证该子路径导出在 `0.3.0-rc.4` 与 `0.4.0-rc.1` 均存在且可正确完成类型合并。
4. **系统性清理 `0.2.x` 专属运行时垫片（同时保留 `0.3.x` 兼容层与历史磁盘数据兼容红线）**：
   - [src/client/index.ts](../../../src/client/index.ts)：`syncEntries`、`readContextHealthEnabled`（主配置旧字段回退部分）与 `alertsController` 直接消费 `SyncedConfig`，移除 `0.2.x` 的 `configForms` 只读回退（保留 `configForms` 用于 `TokenUsageCard` / `TokenUsageSection` 写操作以及 `token-usage-context-health` 子组件读写）；`conversation.view` 改用强类型 `ctx.slots.register`（配合 [UsageView.tsx](../../../src/client/UsageView.tsx) 与 [usage-dock.ts](../../../src/client/usage-dock.ts) 对齐 `ConversationFocus` / `ConversationViewRequest`），移除 `as unknown` 包装；`openPluginSettings` 移除无 `pluginNavigation` 时的 `selectMainPanel('plugins')` 回退。
   - [src/client/UsageRailView.tsx](../../../src/client/UsageRailView.tsx)：移除 `readSessionFromListState` 的 `legacyCurrent` 回退，只读 `retainedBy.mainView > 0`。
   - [src/budget-guard.ts](../../../src/budget-guard.ts)：移除 `new LlmError(text, code as never)` 分支，统一通过 `LlmError.fromFailure` 构造。
   - [src/route-admission.ts](../../../src/route-admission.ts)：移除 `connection.admit` 二次鉴权路径，导出 `peerStatusOf` 直接校验宿主 `webServer` 传入的第 3 参数 `peer`（缺失或畸形时继续 fail-closed 返回 503）。
   - [src/index.ts](../../../src/index.ts)：移除启动阶段无 `ctx.agents.turnBoundaryOf` 时调用 `session.snapshotEvents()` 的回退分支。
   - **明确保留**：`UsageView` 的 `data-conversation-composer-overlay` 与 `position: sticky` 双代布局探测、`remote:pluginManager` / `remote.pluginManager` 双键注入等 `0.3.x` 兼容逻辑；以及 `providers.json` 旧名归一化、`web-call.ts` 早期 `{ query }` 解析、`usage-log` / `sessions.json` 历史行读取、`repairLegacyImageCompressedSessionLogs` 等全部历史磁盘数据只读兼容逻辑。

## Alternatives considered

- **在 `peerDependencies` 使用单段区间 `>=0.3.0-0 <0.5.0-0`** —— 否决。经实测验证，在 npm/pnpm plain semver（`includePrerelease: false`）下，`>=0.3.0-0 <0.5.0-0` 中不存在 `[0, 4, 0]` 预发布比较器，会将 `0.4.0-rc.1` 误判为不满足；拆为 `>=0.3.0-rc.4 <0.4.0-0 || >=0.4.0-0 <0.5.0-0` 两段才能同时满足 `0.3.x` 与 `0.4.x` 预发布和正式版本。
- **继续保留 `0.2.x` 兼容直到 `0.4.0` 正式版后再清理** —— 否决。`0.4.0-rc.1` 已发布且 `0.3.0-rc.4` 已成稳定下限，此时退坡 `0.2.x` 可同步完成 `MessageSourceMap` 声明迁移并在 `0.4.0-rc.1` 基线上做全量验证，避免三代并行摩擦。
- **在 `src/route-admission.ts` 中对 `peer === undefined` 直接放行** —— 否决。尽管真实 `0.3+` `webServer` 默认 `auth: 'required'` 会拦截未认证请求，但插件层对缺失 `peer` 继续 fail-closed 返回 503 更安全，测试中的 mock `WebServer` 显式传入模拟的 owner `peer` 即可。

## Consequences

- 获得：
  - 插件同时覆盖 DSH `0.3.0-rc.4+` 与 `0.4.0-rc.1+` 两代宿主，开发期类型检查直接锚定 `0.4.0-rc.1`。
  - 删除了跨 `0.2.x` 的 6 处运行时/类型兼容垫片与对应过时单测，代码契约更清晰。
- 代价：
  - 仍在使用 DSH `0.2.x` 的用户将无法安装新版本（由 `engines.dsh` 与 `peerDependencies` 拦截，需升级宿主至 `>=0.3.0-rc.4`）。
  - 仍保留 `0.3.x` 与 `0.4.x` 的运行期特征探测逻辑（待未来放弃 `0.3.x` 时再统一清理）。

## Related

- 部分取代：[运行时兼容下限与开发基线](./2026-12-12-dsh-compat-floor-and-dev-baseline.md)（取代第 1、2、3 项中的 `as never` 与宽松包装、第 4 项及第 6 项所涉下限条款）
- 前置调研：[以运行期特征探测完成 DSH 0.4.0-alpha.2 兼容与失准修复](./2026-12-26-dsh-0-4-compat-adaptation.md)
- 后续可选特性提案：[DSH 0.4.0 可选新特性跟进提案](../proposed/2026-12-26-dsh-0-4-adaptation-and-features.md)
