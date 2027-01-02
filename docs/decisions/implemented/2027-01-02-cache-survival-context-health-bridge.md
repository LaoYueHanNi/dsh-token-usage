# DR: 缓存存活曲线与上下文体检、主动压缩及压图台账生态打通

Status: implemented

## Problem

在 [发消息前缓存丢失预警](../implemented/2026-12-24-pre-send-cache-survival-prediction.md)、[单会话运行时上下文健康监控与三维正交体检模型](../implemented/2026-11-28-session-context-health-model.md)、[上下文体检子组件化与主动压缩协同](../implemented/2026-12-07-context-health-subcomponent-and-active-compaction.md) 及 [请求图片压缩](../implemented/2026-12-16-request-image-compression.md) 各自独立落地后，四条链路之间仍存在三处明显割裂：

1. **硬编码 5 分钟 TTL 与真实缓存寿命脱节**：`src/context-health.ts` 维度 1（前缀局部性）仍使用固定常量 `CACHE_IDLE_EXPIRY_MS = 5m` 剔除自然超时轮次——对 DeepSeek 盘级 LRU（真实寿命常为 30 分钟至数小时）而言，超过 5 分钟发生的异常前缀失效被错误跳过；对部分短 TTL 中转路由（如 2–3 分钟失效）而言，自然过期又被误计为缓存不稳定浪费。
2. **缺少「零损压缩窗口」经济学联动**：上下文压缩的主要顾虑是重建热前缀缓存的 CapEx 惩罚。当会话静默时长已跨过该 `(provider, model)` 拟合出的真实 `missFromMs` 时，服务端缓存已自然失效，此时压缩的边际缓存重建惩罚接近于 0；但体检卡片与主动压缩门控仍按热缓存惩罚计算 $N_{\text{be}}$ 并可能以 `economics-roi` 抑制建议。
3. **压图变更样本污染缓存存活曲线**：当用户在长会话中途首次开启请求图片压缩、切换压图预设（改变 `variantId`）或关闭压图时，历史消息里的图片字节体发生重写，导致前缀哈希变化并在极短静默间隔内触发必然缓存丢失。若不剔除这类样本，短间隔丢失会被送入 Weighted PAVA 拟合，拉低该模型族的 `missFromMs` 甚至产生虚假早过期预警。

## Decision

打通 `cache-survival`、`image-compression-log`、`context-health` 与 `active-compaction-policy` 四层模块，实现单一拟合真源与防污染闭环：

1. **压图变更样本防污染（`src/cache-survival.ts`、`src/cache-survival-store.ts`）**：
   - 在保持 `src/cache-survival.ts` 纯浏览器安全、零 Node I/O 的前提下，定义轻量结构类型 `CacheImageCompressionEvent` 并在 `ExtractSampleOptions` 末尾追加可选 `imageCompressions`。
   - `extractCacheTransitionSamples` 按会话将压图事件精准归属到对应主请求，并追踪每个 `attachmentId` 的 `variantId` 演化，剔除三类失真转换：
     1. 切换压图预设/参数导致同一 `attachmentId` 出现新 `variantId`（无论命中率如何直接剔除）；
     2. 首次开启压图触发 `kind: 'compressed'` 且伴随非命中（`retention < CACHE_RETENTION_HIT_MIN`）；
     3. 中途关闭压图导致上一轮带压图记录而当前轮缺失且伴随非命中。
     持续开启压图期间在对话末尾新附图片并保持缓存命中的干净样本继续保留。
   - `readRecentCacheSamples` 自动通过轻量 `stat()` 签名（`ino:size:mtimeMs`）按需读取 `<dataDir>/image-compressions.jsonl` 并纳入样本缓存指纹 `fingerprint`，使 `fields=chip`、`fields=cache-survival`、`agent-tool` 与 `ContextHealthService` 全部自动免疫压图样本污染。
2. **用按 `(provider, model)` 拟合的真实 `missFromMs` 取代硬编码 5 分钟 TTL（`src/cache-survival.ts`、`src/context-health.ts`、`src/context-health-service.ts`）**：
   - `src/cache-survival.ts` 导出 `buildCacheExpiryThresholdMap` 与 `lookupRouteCacheExpiryMs`，复用 `summarizeCacheSurvivalOverview` 的 Weighted PAVA 拟合结果提取已达拟合门槛（`status === 'fitted'`）的路由阈值。
   - `ComputeSessionContextHealthInput` 新增可选 `resolveCacheIdleExpiryMs?: (provider, model) => number | undefined`，`ContextHealthTurnSample` 补充可选 `startedAt` 以还原精确静默间隔。维度 1 优先使用拟合 `missFromMs`，当路由样本不足、未启用或解析失败时优雅回退默认 `CACHE_IDLE_EXPIRY_MS`（5 分钟），并在 `axes.locality` 透出 `cacheIdleExpiryMs` 与 `cacheIdleExpirySource`（`'fitted' | 'default-5m'`）。
   - `ContextHealthService` 默认复用 `readRecentCacheSamples` 内存缓存并按 `samples` 引用缓存阈值映射表，零额外磁盘扫描；阈值或零损窗口跨界时自动失效单会话 LRU。
3. **零损压缩窗口识别与主动压缩优先门控（`src/context-health.ts`、`src/context-health/active-compaction-policy.ts`、`src/client/ContextHealthCard.tsx`）**：
   - 仅当当前活跃路由存在**真实拟合**的 `missFromMs`（`cacheIdleExpirySource === 'fitted'`，绝不用默认 5 分钟回退值误判）、会话非流式、非刚完成压缩、存在可压缩空间且 `computedAt - lastTurnEndedAt >= missFromMs` 时，在 `economics.painlessCompactionWindow` 标记 `{ active: true, missFromMs, idleMs, lastTurnEndedAt }`，并在 `breakEvenBreakdown` 中免除热缓存重建溢价项（`cachePenaltyWaived: true`），准确反映边际缓存惩罚 ≈ 0 后的低回本轮数。
   - 主动压缩门控 `evaluateActiveCompactionGate` 在零损压缩窗口激活时：对 `warn` 态直接绕过 `economics-roi` 抑制；对原本 `ok` 但已具备中等上下文压力（`>= 50%`）或滞留占比（`>= 30%`）且通过物理下限 `physical.passesGuard` 的会话，将其优先提升为 `warn`（归因 `painless-compaction-window`，仍受全部退避、冷却与熔断约束），并在 `<system-reminder>` 中向模型说明边际缓存惩罚接近于零。
   - 前端 `ContextHealthCard` 严守紧凑克制原则：在「压缩回本测算」标题旁仅渲染紧凑微标「无痛窗口 / Zero-loss」与复用 `HoverHint` `?` 按钮，在「缓存稳定性」轴标题右侧以 `?` 按钮说明生效的自然超时阈值，不堆常驻说明小字；空闲且处于零损窗口时同步开放底部一键「立即压缩」按钮。

## Alternatives considered

- **未拟合出真实 `missFromMs` 时也用默认 5 分钟回退值判定零损压缩窗口** —— 淘汰。DeepSeek 盘级 LRU 缓存实际寿命远大于 5 分钟，若在 6 分钟静默时错误宣称「缓存已自然失效，零损压缩窗口开启」，反而会误导用户在热缓存上主动发起全价重建。因此零损窗口严格限定 `cacheIdleExpirySource === 'fitted'`，宁缺毋滥。
- **直接剔除所有携带 `kind: 'compressed'` 的转换样本（包含高命中率样本）** —— 淘汰。持续开启压图期间用户每新发一张截图都会产生一条 `kind: 'compressed'`，该图位于前缀末尾并不破坏前序缓存。若连干净的 `hit` 样本也一并丢弃，会人为减少图片重度用户的基线命中样本；改为「变体切换无条件剔除 + 首次压图/关闭压图仅在非命中时剔除」既彻底防污染，又保留正常命中观测。
- **把 `ImageCompressionLog` 直接注入 `src/cache-survival.ts`** —— 淘汰。`cache-survival.ts` 是浏览器与服务端共用的纯核心模块，引入 `node:fs` 会破坏前端构建边界。保持纯结构接口在 `cache-survival.ts`，由服务端 `cache-survival-store.ts` 以 `stat()` 签名缓存读取最解耦。
- **在零损窗口激活时绕过所有冷却与物理下限强制提醒模型压缩** —— 淘汰。即便是零损窗口，如果上下文过轻（未达物理可压缩下限 `8K / 20%`）或模型刚明确暂缓/刚压缩，反复打扰仍会制造噪音并破坏对话连贯性；保留物理下限与全部防抖冷却是正确边界。

## Consequences

- **所得**：上下文体检的自然超时过滤告别一刀切 5 分钟魔数，随真实路由缓存寿命自适应；静默跨过真实失效阈值后的「零损压缩窗口」在回本测算、主动压缩门控、提醒文案与卡片一键压缩间形成完整闭环；开启/切换/关闭请求图片压缩不再污染缓存存活拟合曲线。
- **代价**：`cache-survival-store.ts` 增加一次对 `<dataDir>/image-compressions.jsonl` 的轻量 `stat()` 校验（文件不存在时 `ENOENT` 快速返回）；`ContextHealthService` LRU 命中检查增加零损窗口跨界判定，确保静默跨过 `missFromMs` 时及时翻新快照。
