# DR: 发消息前缓存丢失预警

Status: implemented

## Problem

在长对话或间歇性使用场景下，用户在输入框准备发送下一条消息前，无法直观判断服务端前缀缓存（prompt cache）是否已经失效。一旦切了模型/渠道、刚经历上下文压缩，或静默超过服务商实际的缓存保留区间，发送后整段历史前缀都会重算并产生显著的冷启动费用与延迟。

既有能力中，[从上报用量推导缓存提示](2026-10-25-cache-hints-from-reported-usage.md) 仅在请求结算后对单条历史请求贴事后「缓存过低」诊断标签，无法在发消息前提醒。而在主流 Coding Agent / Harness（如 Claude Code、OpenCode、Pi、Codex CLI）中，常见的缓存倒计时建立在固定协议 TTL（如 Anthropic 的 `5m` / `1h`）之上；DSH 的主要使用场景则以 DeepSeek 分布式盘级 LRU 缓存（官方“数小时到数天”，随集群负载动态驱逐）与多厂商聚合中转网关为主，不存在固定可查的 API TTL，且不同适配器在零命中时的字段语义存在差异（如 `llm-pi-ai` 在缓存读为 0 时直接省略 `cacheReadTokens`）。

## Decision

建立「无损观测样本提取 → 单向超时丢失拟合（Weighted PAVA）→ 零轮询前端实时预警」三层架构，在 [输入框停靠栏费用胶囊](2026-09-25-usage-pill-in-composer-dock.md) 中**只做单向缓存丢失预警，绝不承诺「还在缓存」**：

1. **无损连续请求观测样本、模型族归集与内存滑窗缓存（`src/cache-survival.ts`、`src/cache-survival-store.ts`）**：
   - 从近 45 天的 [按事件日落盘](2026-09-03-event-day-files.md) `usage-YYYY-MM-DD.jsonl` 中实时提取连续同路由主请求观测样本 `CacheTransitionSample`（保留 `provider`、`model`、`at` 结算时间戳、`idleMs` 静默间隔、`prevPrompt` 前一次请求总前缀 token 数与 `retention = clamp(cacheRead / prevPrompt, 0, 1)`）。
   - 连续请求对必须匹配相同的 `provider` 与原始 `effectiveModel`（避免会话内切换不同日期快照被误算为静默超时）；落入样本时通过 `normalizeCacheModelFamily` 仅剥离末尾日历快照后缀（`-YYYY-MM-DD` / `-YYYYMMDD` / `-YYYYMM` / `-MMDD`，保留网关路径前缀与 `-v4.1` / `-M4` 等版本标识），使同模型不同日期快照（如 `deepseek-v4.1-flash-1017` 与 `1214`）共享历史超时证据。
   - 忽略 `aux` / `web` / `failure` 记录；遇独立 `compaction` 记录断开连续链，跳过携带 [压缩归因](2026-10-28-compaction-attribution-badge.md)（`compactionAttribution`）或前缀回退超过 15%（截断/重放）的相邻对，并按渠道最小前缀阈值过滤（DeepSeek 官方/账号 64 tokens，其余默认 2048 tokens）；同时结合 `image-compressions.jsonl` 剔除因首次开启压图、切换压图预设或关闭压图引发消息体哈希变化导致的失真样本（详见 [缓存存活曲线与上下文体检生态打通](2027-01-02-cache-survival-context-health-bridge.md)）。
   - 对曾经上报过正 `cacheReadTokens` 或 `cacheWriteTokens` 的渠道/模型，将后续连续请求中省略的 `cacheReadTokens` 视为 `0`（明确丢失缓存）；从未表现出缓存能力的渠道则跳过，避免把无缓存能力误报为缓存丢失。
   - 样本集合仅驻留内存（`readRecentCacheSamples`），复用 `record-cache` 既有的「历史日冻结 + 当天按文件戳刷新」解析结果并以 `recordCacheGeneration`、本地日历日、规范化版本号与 `image-compressions.jsonl` 文件签名构成指纹；数据目录迁移或衍生状态失效时通过 `clearCacheSurvivalStore` 清空；不改动磁盘持久化格式，100% 可从 JSONL 重建。拟合出的按路由 `missFromMs` 同步通过 `buildCacheExpiryThresholdMap` 反哺上下文体检与零损压缩窗口。
2. **单向缓存丢失拟合与区间删失生存分析（`CacheHitPredictor`、`fitCacheSurvival`）**：
   - **统计原理**：发消息后观测到的命中/丢失属于生存分析中的**当前状态数据（Current-Status Data / Case-I 一型区间删失数据）**——一次命中仅说明真实存活时间 $T > t$，一次丢失仅说明 $T \le t$（即 `miss` 时间戳本质是“隔了多久回来检查/收尸的时间”，而非真实失效瞬间）。对其条件生存曲线 $S(t) = P(\text{hit} \mid \text{idleMs} = t)$ 做非参数最大似然估计（NPMLE），在数学上严格等价于单调不增的加权池相邻违背者算法（Weighted PAVA）。
   - 默认实现 `createSurvivalCurvePredictor`（策略名 `weighted-pava-miss-v3`）对 `retention >= 0.6` 记为命中、`retention <= 0.15` 记为丢失（忽略中间灰区），按 14 天半衰期做指数时间衰减以自适应服务商策略变化；PAVA 借助短间隔高频 `hit` 块自然吸收 `0s` / `15s` 等瞬时路由抖动 `miss`，避免把偶发抖动误判为超时丢失。
   - **只输出失效阈值 `missFromMs`（不输出 `hitBelowMs`）**：确认存在稳定存活基线（`hitCount >= 3` 且存在 $S \ge 0.55$ 的存活块）后，取最后一个存活块之后**首个失效块（$S \le 0.45$）的左端点 `minIdleMs`** 作为 `missFromMs`，且要求失效区及之后的真实超时丢失样本数 `expiredMissCount >= 2`（避免短间隔抖动凑数）；样本不足时返回 `insufficient-data`。取左端点避免被偶发长间隔“晚收尸”样本（如隔夜 12 小时）拖慢预警，若该左端点属于高峰偶发提前失效，后续在该时长内的真实命中会自动被 PAVA 合并吸收并将阈值后推（自愈纠偏）。
   - **仅限同 `provider + modelFamily` 拟合，不做同 `provider` 跨模型 L2 回退**：聚合中转网关（如多厂商网关）下不同底层模型的缓存寿命可相差数十倍（如半小时级 vs 天级），跨模型回退会导致严重的跨厂商污染。
3. **随 `fields=chip` 下发与前端零轮询预警（`src/wire.ts`、`src/stats-route.ts`、`src/client/CostPill.tsx`）**：
   - `SessionChipStatsPayload` 携带可选字段 `cacheSurvival?: PreSendCacheSnapshot`（包含最新主请求锚点 `anchor`——同时记录归集用的模型族 `model` 与前端切模型比对用的原始 `requestModel`，确保切换模型快照版本也能立即命中确定性 `model-switch`——以及服务端拟合结果 `survival`）。
   - 前端通过纯函数 `evaluatePreSendCacheStatus(snapshot, nowMs, chipSelection)` 实时结合输入框当前选中的模型/渠道与本地时钟判定，仅输出 `'miss' | 'unknown'`：
     - **确定性丢失**（`tier: 'deterministic'`）：切换模型/渠道（`model-switch`）或上次主请求后发生过上下文压缩（`compaction`），立即翻转为 `miss`。
     - **经验超时预警**（`tier: 'provider-model'`）：静默时长达到 `missFromMs` 时翻转为 `miss`（`idle-expired`）；未达到时保持 `unknown` 并给出单次 `nextCheckAtMs = anchor.endedAt + missFromMs`，复用 `CostPill` 既有边界定时器精准到点唤醒（零轮询）。
   - UI 呈现克制紧凑：不再展示「预计命中缓存」横幅；仅在 `verdict === 'miss'` 时于胶囊触发器追加 `无缓存` 微标，并在展开面板峰谷横幅下方渲染单行缓存丢失提醒，明确区分确定丢失（「下条将丢失缓存」+ 短因 `已切模型/渠道` / `上下文已压缩`）与经验超时预警（「下条可能丢失缓存」+ `>xm`），将静默时长、样本统计与动态驱逐说明收敛进复用的 `HoverHint` `?` 按钮。
4. **全局按需观测视图（`fields=cache-survival`、`src/client/CacheSurvivalDialog.tsx`、`src/client/TokenUsageSection.tsx`）**：
   - 在 `/token-usage/stats` 新增 `fields=cache-survival` 短路只读响应，直接复用内存滑窗样本返回近 45 天内所有 `(provider, modelFamily)` 的生效阈值、命中与超时丢失次数、已吸收的短间隔抖动数及历史观测区间（零额外路由注册、零持久化成本）。
   - 在全局「用量分析」与「上下文体检」筛选栏尾部「定价表」按钮左侧并排提供「缓存观测」轻量入口，点击按需打开「缓存丢失观测」`<dialog>` 观测表，消除学习过程的黑盒感，同时支持横向对比不同供应商/中转网关的实际缓存保持表现；详细拟合说明统一收进标题与行末 `?` `HoverHint`。

## Alternatives considered

- **双向预测（同时输出 `hitBelowMs` 承诺「下条预计命中缓存」）** —— 动态 LRU 缓存受集群多租户负载影响，单次低谷期的超长间隔幸运命中（例如隔夜 23 小时命中 99.9%）会在 PAVA 尾部形成 100% 存活块，瞬间将 `hitBelowMs` 拉高至 23 小时，从而在高峰期给用户做出虚假的「还在缓存」承诺。改为单向缓存丢失预警后彻底消除此类误导，正常连续对话时也不增加界面噪音。
- **直接使用所有丢失样本的间隔均值、最小值或上界（右端点）** —— 丢失日志里夹杂 `0s` / `15s` 级别的路由抖动与偶发驱逐，裸取最小值会被瞬时抖动打穿；另一方面，`miss` 时间点是用户“隔了多久回来检查”的删失上界，直接取均值或失效块右端点（如 3 小时、12 小时）会被用户的长尾停顿严重拖慢而丧失预警价值。采用带指数衰减的 Weighted PAVA 过滤短间隔抖动，并取首个稳定失效块的左端点 `minIdleMs`，兼顾抗噪性与预警灵敏度。
- **保留同 `provider` 跨模型 L2 回退** —— 在直连单一厂商时或许近似成立，但在 DSH 广泛使用的多厂商聚合中转网关下，同一 `provider` 路由同时承载半小时级显存缓存模型与天级盘级缓存模型，跨模型借用样本会把短 TTL 模型的超时丢失误套到长 TTL 模型上；改用末尾日期快照归一化（`normalizeCacheModelFamily`）在同模型族内复用样本，既缓解版本迭代带来的样本碎片化，又严格隔离不同底层模型。
- **对所有厂商套用固定 TTL 倒计时（如 5m / 1h）** —— 仅适用于 Anthropic 等提供明确协议级 TTL 的厂商；对 DeepSeek 盘级 LRU 与各类黑盒中转站而言，固定 5m 倒计时会产生海量误报。保留抽象 `CacheHitPredictor` 接口，后续如需为显式声明固定 TTL 的协议路由叠加规则层，可直接扩展而不破坏现有契约。
- **在 `rollup.json` 持久化固定时间桶 `{ hit, miss }`** —— 提前离散化会永久丢失精确时间戳 `at`、静默时长 `idleMs` 与前缀规模 `prevPrompt`，且耦合磁盘 schema；从近 45 天 JSONL 提取无损样本并做内存指纹缓存既保持零持久化耦合，又满足 `fields=chip` 的低延迟要求。
- **忽略 `cacheReadTokens === undefined`** —— 宿主部分适配器（如 `llm-pi-ai`）在服务商返回 0 缓存读时会省略 `cacheReadTokens` 字段，直接跳过会丢弃绝大多数超时丢失样本。改为先扫描渠道/模型历史缓存能力，仅对具备缓存能力的路由将省略值还原为 `0`，对无缓存能力的透传网关保持跳过。

## Consequences

- 所得：用户在发消息前即可收到可靠的确定性丢失提醒（切模型/渠道、上下文压缩）与基于该模型族历史超时丢失的经验预警（`>xm`），彻底避免“单次长间隔幸运命中误导用户仍在缓存”和“聚合网关跨模型互相污染”，全程零额外网络轮询、零磁盘 schema 变更。
- 代价：在用户极少对同一旧会话隔长间隔续聊、以致该模型族近 45 天内不足 2 次真实超时丢失时，静默超时分支保持静默不提示（仍保留切模型/压缩的确定性提示）；首次读取近 45 天 `usage-*.jsonl` 构建内存样本缓存时会产生一次轻量扫描（后续命中内存指纹缓存）；动态 LRU 服务商的经验阈值仍具概率性，因此界面明确以「可能丢失缓存」及 `HoverHint` 提示仅供参考。
