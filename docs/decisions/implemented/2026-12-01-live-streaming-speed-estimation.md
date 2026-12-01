# DR: 生成中请求的实时输出与滑窗速度估算

Status: implemented

## Problem

会话用量页的请求池（顶部「最新请求」卡片与下方「实时请求」表格）此前仅在流结束收到服务端 `usage` 后才展示输出 token 数与单次速度；处于「生成中（`streaming`）」的请求无论正在主会话还是并发子会话中运行，其输出与速度均保持 `—`。对于长输出或并发生成场景，用户无法在生成过程中直观判断当前的吐字速率、是否发生卡顿以及已生成规模。

## Decision

- **增量计量与 3 秒滑动窗口（`src/live-stream-meter.ts`）**：
  - `RequestObserver` 在 `llm/stream` waterfall 消费每一个流式增量（`text-delta`、`reasoning-delta`、`tool-call-delta`）时，按无舍入浮点脚本感知规则（ASCII `÷ 4`、非 ASCII `÷ 1.5`）累加原始估算 token，避免单字符 chunk 逐片 `Math.ceil` 造成的累加膨胀；`tool-call-delta.name` 按 `(id || index)` 仅计一次，防止 `llm-pi-ai` 等适配器重复携带工具名造成虚高。
  - 每个正在生成的 `LiveAttempt` 维护一个 `LiveStreamMeter`，按 250ms 桶记录过去 3 秒窗口内的增量（时钟回拨时并入尾桶以保持单调有界）；`snapshot(asOf)` 时按首字生效起点对跨窗口左边界的桶做有效区间线性插值、保留当期写入桶全量，并沿用 `PERF_STREAM_MIN_GEN_MS`（500ms）首字后最小跨度门槛（未满 500ms 仅显示已输出估算，不显示速度；超过 3 秒无新增量时速度自然衰减至 0）。流结束、`turn/end` 兜底终结或 `cleanup` 驱逐时同步释放对应计量器。
- **按 `(provider, model)` 在线自适应校准（`ModelTokenCalibrator`）**：
  - 每次请求正常完成（`finish` 判定为 `completed`）且收到服务端官方 `usage.outputTokens`（且 `actual >= 20`、`raw >= 10`）时，用 EMA（`α = 0.35`，钳位在 `[0.4, 2.5]`，上限 128 组 LRU）在线更新该 `(provider, model)` 的校准倍率，避免被中断/失败的残缺样本污染，并使同一进程后续流式估算自动贴合对应模型与语种的真实分词密度。
- **契约显式区分与防污染边界（`src/wire.ts`、`src/session-request-details.ts`）**：
  - `RequestDetailView` 保持 `outputTokens` / `speed` 类型不变，新增 `outputEstimated?: true` 与 `speedEstimated?: true`，仅在 `state === 'streaming'` 且未收到真实 `usage` 时输出；`SessionRequestDetails.liveCapability` 保持 `'lifecycle'`，表示仍无供应商官方流中实时 `usage`。
  - 实时估算值只用于 `streaming` 行展示，绝不喂入 `priceOf`、`assessRequestCache`、会话汇总、趋势图或持久化 JSONL；请求一旦结算（`completed`），立即切换为官方 `usage.outputTokens` 与 `settledSpeedOf` 全段速度，估算标记随即消失。
- **前端视觉区分与 500ms 流式轮询（`src/client/RequestPool.tsx`、`src/client/UsageView.tsx`）**：
  - 顶部「最新请求」卡片和下方「实时请求」表格中所有 `streaming` 行统一以 `~` 前缀 + `.metricEstimated` 强调色展示实时输出与瞬时速度，并通过 Tooltip 说明“流式实时估算，完成后按实际用量结算”；已结算行无 `~` 前缀，视觉上严格区分。
  - 当列表存在 `streaming` 请求时，串行轮询间隔从 `1_000ms` 提频至 `500ms`（仅 `waiting` 时仍为 `1_000ms`，空闲仍为 `5_000ms`），保证多行生成中指标平滑跳动而不引发并发取消风暴。

## Alternatives considered

- **使用首字以来的累计均速** —— 被放弃：累计均速对长输出后半程的突然卡顿或加速极不敏感，无法像 3 秒滑动窗口那样即时反映当下吐字速率变化。
- **引入本地 BPE / 模型分词器包计算精确 token** —— 被放弃：不同厂商与开源模型词表各异且包体积较大，引入重型依赖违背插件轻量原则；无舍入脚本启发式配合按 `(provider, model)` 的在线 EMA 校准零依赖即可覆盖多模型。
- **不区分估算值与结算值（省略 `~` 前缀与标识位）** —— 被放弃：估算值与供应商最终账单口径存在微小偏差，不做视觉区分会让用户在请求结束数字微调时误以为数据跳变或出错。
- **将 `liveCapability` 改为 `token-progress`** —— 被放弃：`token-progress` 的契约语义是供应商协议提供了权威实时计数，在协议现状未变时改名会误导既有契约和下游判断。

## Consequences

- 代价：每条进行中的流增加一个轻量的 250ms 桶数组（常驻 ≤ 14 个桶，流结束立即释放）及最多 128 组模型校准倍率；`streaming` 态存在时每 500ms 触发一次 `fields=session` 串行拉取，略微增加活跃页签时的本地 HTTP 查询频率。
- 所得：顶部「最新请求」卡片与下方表格里所有并发「生成中」请求均可实时跳动显示已输出 token 与近 3 秒瞬时速度，既能敏锐感知卡顿又能与结算后的精确指标清晰区隔，同时完全保持账务、缓存诊断与持久化日志的绝对准确。
