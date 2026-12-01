# DR: 跨 Preset 隔离域与多级优先级的压缩策略解析

Status: implemented

## Problem

在 DSH 的 Web 与 Desktop 运行时中，Host 层的 `compaction-basic` 默认处于禁用状态（`disabled: true`），真正的 `compaction` 服务实例由各个 Agent Preset（如 `standard`、`ptc` 或用户自定义 Preset）通过 `isolate: { compaction: true }` 隔离在各自的 Cordis 子 realm 中，且支持在全局配置、Preset 内嵌配置、`modelPolicies` 以及更高优先级的 `cordis.patch.yml` / `--patch` 覆盖层之间逐层覆盖。

此前 `dsh-token-usage` 在 Host 上仅通过 `ctx.get('compaction')` 读取策略，在 Web/Desktop 环境下固定返回 `undefined`，导致插件对所有会话均回退到默认的 `thresholdRatio = 0.8` 与 `headroomTokens = 65536`，与用户在自定义 Preset 或 `modelPolicies` 中生效的真实压缩触发线出现严重偏差；同时，LRU 缓存键未纳入生效的压缩策略与容量指纹，也未支持 `compaction-basic` 的 `retainTokens` 绝对保留预算以及基于 `sessionPersistence.open` / `stat` 的冷会话 `agentPreset` 解析。

## Decision

在 `src/context-health-service.ts`、`src/context-health.ts`、`src/sync.ts` 与 `src/index.ts` 中落地按会话解析、严格保序的压缩策略解析与缓存失效机制，零新增运行时依赖：

1. **多级作用域解析优先级（由高到低）**：
   - **活会话所属 Preset 隔离域**：先通过 `ctx.agents.get(sessionId)` 取得活跃 Agent，优先调用官方 `ctx.agentPresets.serviceFor(agent, 'compaction')` 读取该 Agent 绑定 Preset 修订的隔离实例 `config`，次之检查 `agent.ctx.get('compaction')`。
   - **同 Preset 活跃同伴 / Loader 合并声明（冷会话与历史扫描）**：按 `agentPresets.presetForSession(liveSession)` → 日志最后一个 `agent-preset/selected` 事件 → `SessionHeader.agentPreset`（含 `liveSession.header`、`syncHistory` 传入的 `header.agentPreset`，以及 `sessionPersistence.open` / `stat` / `sessionQuery.readSurface` 读取结果）→ 无 Host 全局 `compaction` 时回退 `agentPresets.defaultId` 解析出 `presetId`。若存在运行同 `presetId` 的活跃 Agent 则直接复用其 `serviceFor(..., 'compaction')`；否则遍历已由宿主合并过各层 `cordis.patch.yml` 与 `--patch` 覆盖的 `ctx.loader.entries()`，递归展开 `@deepseek-ai/dsh-agent-preset` 声明的 `plugins`（含嵌套 `cordis:group`）并跳过 `disabled: true` 节点，取最后一条有效 `compaction-basic` 配置。
   - **Host 全局与 Loader 独立行兜底**：上述均未命中时回退至 `ctx.get('compaction')`（适用于 `headless` / `sdk` 等单 realm 部署），最后回退至 `ctx.loader.entries()` 中启用的非 Preset `compaction-basic` 条目及内置默认值（`0.8` / `65536` / `0.16`）。
2. **模型路由、`modelPolicies` 与保留预算一致性**：
   - 路由优先采用 `liveSession.requestHeader()?.config`，其次采用事件流最新 `request/header` / `request/context` / `assistant/message`，最后回退并补齐 `UsageRecord` 中的 `provider`/`model`。
   - 对齐 `dsh-compaction-basic` 的 `resolveTargetPolicy` 与 `resolveCompactSpec`：`modelPolicies` 精确匹配 `(provider, model)` 覆盖顶层策略；显式 `retainTokens` 与 `retainRatio` 互斥覆盖并传导至 `computeSessionContextHealth` 的压缩后体积估算。
3. **缓存失效保护**：
   - `CacheEntry` 新增 `policyFingerprint`（编码 `contextWindow`、`outputReserveTokens` 与解析后的压缩策略字段），非流式命中校验该指纹并在策略或模型输出上限变更后立即重算；同时在 `loader/volatile-update`、`hmr/reload` 与 `agent-preset/selected` 事件时清空 LRU 缓存。

## Alternatives considered

- **在插件运行时引入 `@deepseek-ai/dsh-scope` 并配合 `agentPresets.acquireScope(presetId)` 创建临时子 scope 读取冷 Preset 服务**：输在运行时打包隔离风险。经检查，桌面端 Profile 的 `node_modules` 未暴露 `@deepseek-ai/dsh-scope`，静态引入会在用户环境触发模块解析失败；相比之下，活会话复用 `agentPresets.serviceFor`（宿主服务方法、零包导入），冷会话结合同 Preset 活跃同伴与 `ctx.loader.entries()` 声明树读取，既能覆盖热/冷/历史回填全路径，又保持零额外运行时依赖。
- **调用 `agentPresets.readDocument(presetId)` 并自带 YAML 解析器解析文档**：输在维护与包体积代价。插件本身无需引入 `js-yaml` 等运行时依赖，且 `readDocument` 返回的是未求值前的 YAML 字符串，而 `ctx.loader.entries()` 已由宿主完成所有 Patch 层合并与结构化展开。
- **通过 `ctx.llm.resolveModelInfo` 实时查询模型默认 `maxTokens` 与 `contextWindow`**：输在潜在网络延迟。部分适配器（如账号或远端目录提供方）的 `resolveModelInfo` 可能触发网络请求，不宜放在前端高频率轮询的 `getSnapshot` 同步热路径；继续依赖本地会话头、`request/context`、`tokenMeter` 与 `sessionProjections` 可保证零额外网络开销。

## Consequences

- **所得**：Web、Desktop 与 CLI 各 Profile 下的单会话体检、历史同步与全局汇总均可精准识别内置预设、自定义预设、各层 `cordis.patch.yml` 覆盖及 `modelPolicies` / `retainTokens` 策略，实时展示的自动压缩线与底层 `dsh-compaction-basic` 真实触发点严格对齐；零新增运行时依赖且不破坏流式零重算契约。
- **代价**：若冷会话对应的 Preset 配置中把数字策略字段写成了未求值的 `!!js` 动态表达式，且当前没有任何同 Preset 活跃 Agent，Loader 静态读取会安全忽略该表达式字段并回退默认值；此外插件对宿主的 `ctx.agents`、`ctx.agentPresets` 与 `ctx.loader` 保持鸭子类型特征探测约定。
