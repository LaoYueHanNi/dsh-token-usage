# DR: 将双时钟工具滞留模型统一回核心上下文体检引擎与 UI

Status: implemented

## Problem

在 [DR: 上下文体检子组件化、主动压缩协同与全链路透明化观测（Beta）](./2026-12-07-context-health-subcomponent-and-active-compaction.md) 中，为补齐既有 UI 体检 `rot` 轴（按跨真实人类用户回合 `stayedUserTurns > tau` 判定）在单 Turn 自治长循环下的盲区，仅在主动压缩门控层 `active-compaction-policy.ts` 单独增加了单轮步龄时钟（`intra-turn-step-rot`，默认 `stayedTurns >= 10` 步、单条 `>= 500` tokens、占比 `>= 45% / 65%`），而 UI 体检引擎 `computeSessionContextHealth` 仍只运行跨用户回合时钟。

这在单 Turn 连续发起数十步工具调用、工具返回占上下文 80%+、压力处于 65%–74%（尚未触及 75% 压力警告线）的真实会话中，导致同一单会话「用量」页出现明显割裂：
1. 上方「最新请求」伴随条已触发橙色 `体检提醒 · 警告（单轮工具滞留）`；
2. 下方「上下文占用」卡片却同时显示绿色 `健康`、`占空间的工具 (0)`、`旧输出重读 ¥0.00`、`上下文状态良好，暂时无需压缩`（而右侧回本测算又提示约 2 轮即可回本），且因卡片判定为 `ok` 而不展示空闲一键 `/compact` 按钮。

## Decision

将双时钟工具滞留评估下沉并统一到核心纯函数体检引擎 `src/context-health.ts`，保持外部持久化和全局看板契约零破坏：

1. **核心体检引擎双时钟融合（`src/wire.ts`、`src/context-health.ts`、`src/context-health-service.ts`、`src/context-health/plugin.ts`）**：
   - `ContextHealthConfig` 新增可选单轮步龄参数（`intraTurnStepAgeTurns = 10`、`intraTurnMinItemTokens = 500`、`intraTurnWarnRatio = 0.45`、`intraTurnCriticalRatio = 0.65`），与 `active-compaction-policy.ts` 共享同一组默认常量；`plugin.ts` 自动把 `activeCompactionPolicy` 的步龄覆写同步给 `ContextHealthService`，并将其纳入 LRU 缓存指纹 `fingerprintConfig`。
   - `computeSessionContextHealth` 在 `rot` 轴并行评估跨用户回合时钟（`user-turn`）与单轮步龄时钟（`intra-turn`，超龄计费步数为 `max(1, stayedTurns - intraTurnStepAgeTurns + 1)`，与 `cacheWasteCost` 保持正交）；当单轮步龄时钟严重级高于跨用户回合时钟时，采用单轮步龄结果（含 `staleCount`、`staleTokens`、`rotRatio`、`staleDragCost` 与 `topStaleItems`），并在 `axes.rot` 上透出可选字段 `basis?: 'user-turn' | 'intra-turn'` 与 `intraTurnStepAgeTurns?: number`。
   - `ContextHealthTriggerReason` 保持 `'axis-rot'` 不变，不破坏 `sessions.json` / `rollup.json` 持久化字段与全局「上下文体检」筛选器；短会话（如 4 步内读入单个大文件）既不满足跨 3 轮用户对话，也不满足单轮停留 ≥ 10 步，继续保持免误报。

2. **主动压缩门控与 UI 卡片精确对齐（`src/context-health/active-compaction-policy.ts`、`src/client/ContextHealthCard.tsx`、`src/client/locales.ts`）**：
   - `evaluateActiveCompactionGate` 识别 `snapshot.triggerReason === 'axis-rot' && snapshot.axes.rot.basis === 'intra-turn'`，在统一快照已升级为 `warn`/`critical` 时仍保留精确归因 `intra-turn-step-rot` 与 `staleBasis: 'intra-turn'`，不退化为跨轮 `axis-rot`。
   - 常规提醒与 `host-prune-only` 共用滞留数据选择。`basis`、阈值、数量、占比和条目都随所选结果输出。常规门控允许严重级更高的实时单轮步龄结果接管。快照选择单轮步龄时，提醒沿用快照的阈值，缺失时回退到策略阈值。跨用户回合快照和缺 `basis` 的旧快照沿用用户回合口径，滞留数量为零且有实时步龄数据时沿用实时回退。剪枝的提醒归因及残余压力分级仍按宿主事件处理。
   - 滞留阈值使用对应时钟的单位，条目 `stayedTurns` 始终表示模型请求步数，跨用户回合筛选出来的条目也以步为单位展示。
   - `ContextHealthCard` 根据 `axes.rot.basis === 'intra-turn'` 切换诊断明细、占空间的工具清单标题与双语口径说明，并在满足压力阈值且会话空闲时自然露出底部一键「立即压缩」按钮。

## Alternatives considered

- **在 `ContextHealthTriggerReason` 中新增 `'intra-turn-step-rot'` 顶层枚举值** —— 淘汰。该枚举已持久化在 `ContextHealthRollupSummary` 并用于全局看板筛选、历史回填与只读 Agent 工具；新增枚举会分散全局「工具输出滞留」筛选维度并增加旧快照兼容分支。保持 `'axis-rot'` + `axes.rot.basis` 即可实现零破坏且信息无损。
- **仅在卡片 UI 侧叠显门控提醒文字，不改动核心体检引擎** —— 淘汰。无法消除卡片内部 `占空间的工具 (0)`、`旧输出重读 ¥0.00`、绿色 `健康` 徽标与右侧“2 轮回本”之间的逻辑矛盾，也无法为空闲会话提供一键 `/compact` 入口。
- **由各提醒分支独立推断滞留口径** —— 相同的单轮步龄快照曾在剪枝提醒里显示为跨用户回合。共用数据选择可让阈值、统计与条目保持同源，事件归因仍由各自的门控条件决定。

## Consequences

- **所得**：单会话「最新请求」体检提醒与「上下文占用」卡片在告警级别、滞留工具清单、旧输出重读开销与手动压缩建议上完全一致；长程单 Turn 自治会话不再在 UI 体检中失明。
- **代价**：单 Turn 连续调用 ≥ 10 步且滞留工具输出占比 ≥ 45% 的会话在持久化 Rollup 中会如实计入 `warn`/`critical` 与滞留重读费；既有短会话与跨回合告警行为保持不变。

## Testing

- `tests/context-health.spec.ts`：覆盖单 Turn 自治长循环触发 `basis: 'intra-turn'` 升级、重读费与 Top 工具清单输出，以及短会话热文件免误报。
- `tests/active-compaction-policy.spec.ts`：覆盖常规提醒与宿主剪枝的单轮、跨用户回合和缺 `basis` 快照，校验实时步龄回退、严重级覆盖、触发原因、统计和步数文案。
- `tests/active-compaction-observability.client.spec.tsx`：覆盖 `ContextHealthCard` 对 `axes.rot.basis === 'intra-turn'` 快照的单轮步龄文案与空闲一键「立即压缩」按钮渲染。
