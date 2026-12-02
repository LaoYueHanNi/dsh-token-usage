# DR: 额度查询拆分为包内可关闭子组件

Status: implemented

## Problem

插件的第三方厂商余额/额度查询功能（`/token-usage/quota`）需要注入宿主 `credentials` 服务读取 API Key 并向厂商接口发起网络请求。此前该逻辑直接耦合在主入口 `src/index.ts` 中，即使通过 `cordis.yml` 将 `quota.enabled` 设为 `false`，`ctx.inject(['credentials'])` 仍会被挂载，且用户无法在 DSH 插件管理面板中直接看到并一键关闭该功能。

## Decision

将额度查询能力抽离为同包下的独立 Cordis 子组件 `token-usage-quota`：

- 新增独立入口 `src/quota/plugin.ts`，承载 `ProviderTracker`、`credentials` / `llm` / `settings` / `agentDefaultModel` / `deepseekAccount` 注入、`QuotaService` 以及 `/token-usage/quota` 路由注册；所有仅用于声明合并的宿主包采用 `import type {}`，避免运行时产生未声明依赖；在 `enabled: false` 时跳过所有宿主凭证与服务注入。
- `src/index.ts` 移除 `@deepseek-ai/dsh-credentials` 引入、`ctx.inject(['credentials'])` 注入与 `/token-usage/quota` 路由注册；仅保留 `config.quota` 字段校验以兼容旧配置，并在检测到该字段时输出弃用迁移日志。
- `package.json` 的 `exports` 新增 `"./quota"`、`"./quota/locale/*.json"` 与 `"./quota/icon"` 导出，`cordis.patch.yml` 声明 `token-usage` 与 `token-usage-quota` 两个组件（默认均开启，兼容现有用户），并在两者的本地化描述与插件详情页中明确区分“主组件不读密钥（仅联网同步公开定价表）”与“额度子组件读密钥并查官方接口、可随时独立关闭”。
- 客户端 `QuotaButton` 将 `/token-usage/quota` 返回 `404` 视为 `{ status: 'disabled', intervalSec: 60 }`；当状态为 `disabled` 时隐藏按钮并停止后台定时轮询（切换会话或模型时仍探测一次，以支持在插件页热重新开启）。

## Alternatives considered

- **拆分为两个独立 npm 包**：可在包级别彻底移除主包 `package.json` 中的 `@deepseek-ai/dsh-credentials` 依赖声明，并允许两者的浏览器 `./client` 独立加载；但会增加用户安装与双包版本协同成本。当前更看重单插件开箱即用与运行时可控开关，因此暂不拆包。
- **仅靠 `config.quota.enabled` 配置开关**：用户无法在插件管理页直接开关子组件，且主入口仍携带凭证注入逻辑，运行时隔离不彻底。

## Consequences

- **所得**：用户可在 DSH 插件管理面板的「包含的组件」中直接看到并随时独立关闭 `token-usage-quota`，关闭后运行时完全不加载凭证模块、不读取密钥、不发起余额查询请求，同时现有用户升级开箱即用。
- **代价**：由于两个子组件仍属于同一个 npm 包，包清单仍保留 `@deepseek-ai/dsh-credentials` 的 `peerDependencies`，且 DSH 客户端 `./client` 绑定在包根入口 `token-usage` 上（单独关闭主组件时配额按钮界面会随之一并卸载）；曾通过主插件旧配置 `quota.enabled: false` 关闭额度查询的用户升级后需按日志提示改在插件详情页关闭 `token-usage-quota` 组件。
