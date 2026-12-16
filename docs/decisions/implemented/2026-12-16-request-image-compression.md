# DR: 通过 `attachments.readImageRequest` 包装实现独立的模型请求图片压缩（Beta）

Status: implemented

## Problem

在长上下文带图会话中，每一轮模型调用都会把上下文内保留的图片随请求完整重传。DSH 路由默认的请求图片预算较为宽松（例如 `llm-pi-ai` 默认单张上限 1 MiB、`llm-deepseek` 默认 2 MiB，base64 编码后进一步膨胀 ~33%），在 4 Mbps 等窄带宽公网网关上，单张或多张大图会直接占满出口带宽，导致每轮首字延迟（TTFT）飙升至 20 秒以上。

我们需要在本插件中提供一个默认关闭的 Beta 开关，覆盖所有图片来源（用户主动上传、模型/工具截图、读图及历史会话旧图），并允许用户按清晰度与流量需求选择压缩档位，同时不能破坏聊天界面查看原图的清晰度，也不能引入沉重的原生二进制依赖。

## Decision

在 `token-usage-context-health` 子组件中新增独立的 `imageCompression` 配置项（默认关闭，不依赖 `contextHealthEnabled` 总开关），通过 [request-image-compression.ts](../../../src/context-health/request-image-compression.ts) 实现以下机制：

1. **统一拦截点：可选注入并可逆包装 `ctx.attachments.readImageRequest`**：
   - 使用 Cordis 可选注入 `ctx.inject(['attachments'], ...)` 探测 `attachments.readImageRequest`，缺失时静默降级，不阻塞无附件服务的 profile 启动。
   - 在 `ctx.effect()` 内包装 `readImageRequest(ref, target, signal)`，卸载时精确恢复原有自有属性描述符或原型方法。
   - 当 `imageCompression.enabled !== true` 时零开销直通原方法；开启时通过纯函数 `tightenImageRequestTarget(ref, target, policy)` **只收紧不放大**地裁剪 `width` / `height` / `imageTargetBytes` / `maxImageBytes`，随后委托给 DSH 原生 `LocalAttachmentStore.readImageRequest` 执行 `sharp` 缩放、WebP/JPEG 质量阶梯编码及按 `variantId` 的磁盘持久化缓存。
2. **三档内置预设 + 可选组合层覆盖**：
   - `compact`（省流）：长边 ≤ 1024px，目标 150 KB，硬上限 250 KB；
   - `balanced`（均衡，默认）：长边 ≤ 1280px，目标 250 KB，硬上限 400 KB；
   - `quality`（高清）：长边 ≤ 1568px，目标 450 KB，硬上限 700 KB；
   - 保留 `maxLongEdge` / `targetBytes` / `maxBytes` 可选配置覆盖，UI 保存仅读写 `enabled` 与 `preset` 并保留用户层已有的高级数值字段。
3. **独立于「上下文体检」**：
   - 在 [TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 的 Beta 区块内以虚线分隔为独立子块，用户可在不开启「上下文体检」与主动压缩的前提下单独启用图片压缩；仅随 `token-usage-context-health` 子组件整体停用而关闭。
4. **对话过程显式感知与独立持久化台账（`ignorable: true` 会话事件 + `image-compressions.jsonl`）**：
   - 通过 `llm/stream` pass-through waterfall 配合 `AsyncLocalStorage` 将当前 `sessionId`、`turn`、`step`、`provider`、`model` 及每张图片的来源角色（`user` / `tool`）透传至 `readImageRequest`；当图片实际发生体积或尺寸缩减时：
     - 首次遇到 `(sessionId, attachmentId, variantId)` 追加一条不带 `surfaceOp` 的 `ignorable: true` 会话事件 `token-usage/image-compressed`（不进入模型上下文、不占 Token、未装插件的宿主自动忽略）；
     - 同步通过 [image-compression-log.ts](../../../src/context-health/image-compression-log.ts) 写入插件数据目录独立台账 `<dataDir>/image-compressions.jsonl`（纳入 `migrate.ts` 迁移白名单，物理隔离于记账分片 `usage-*.jsonl`），并区分 `kind: 'compressed' | 'reused'` 与 `turn`/`step` 锚点，供后续单会话用量 Tab 与全局 Tab 统计及请求区间锚定使用。
   - 前端零轮询消费该事件流：在 `conversation.chat.node` 以原生 24px 左对齐过程行渲染（与 `上下文注入`、`思考` 过程行视觉一致），同时在 `conversation.composer.dock` 展示与 `CostPill` 同排的「已压图」状态胶囊及明细浮层。

## Alternatives considered

- **在 `llm/stream` waterfall 中拦截并重写请求消息**：DSH 的 `llm/stream` 入参 `options` 已被 `deepFreeze` 且 `next()` 为无参回调，插件无法通过 `next()` 向底层 adapter 传递改写后的 `messages`，除非完全接管底层 HTTP 发送，侵入性与维护成本过高。
- **在 `attachments.saveImage` / `tools/post-execute` 入库前直接压缩**：会直接覆盖持久化对象，导致 Web UI 通过 `attachments.readImage()` 渲染历史记录时原图变模糊；同时无法压缩已有历史会话里的旧大图。
- **在插件内自行引入 `sharp` 等原生图像处理库**：会打破本插件零 runtime 依赖的轻量分发约束，带来跨平台二进制构建与版本冲突风险；复用 DSH 原生 `readImageRequest` 既零依赖又能共享原生 `variantId` 磁盘缓存与并发去重。
- **挂在 `contextHealthEnabled` 总开关之下**：图片压缩解决的是网络带宽上传瓶颈，与上下文健康体检/主动压缩模型正交，强绑定会迫使只需要省流提速的用户开启额外诊断与扫描逻辑。

## Consequences

- **所得**：
  - 零新增 runtime 依赖，约百行核心代码覆盖用户上传、工具/模型截图与历史会话旧图等全部来源。
  - Web UI 历史图片走 `readImage()`，原图完全无损。
  - 压缩参数仅取决于 `(ref, target, policy)` 且命中 DSH 原生 `variantId` 磁盘缓存，跨轮次输出逐字节一致的 base64，不破坏模型厂商的 Prefix Cache 与 Anthropic `prefix-binding` 签名校验。
- **代价与约束**：
  - 强依赖宿主 `ctx.attachments.readImageRequest`（DSH `v0.3.0-rc.1+`）；在更老版本或未提供该方法的宿主中仅静默降级不生效。
  - 会话中途开启/关闭开关或切换压缩档位会改变后续请求的图片编码结果，触发一次预期内的前缀缓存刷新（已在设置提示中说明）。
  - `computer-use`（CUA）截图阶段同样调用 `readImageRequest` 进行坐标空间对齐；由于 `tightenImageRequestTarget` 保持等比缩放且 CUA 与模型句柄均读取返回的实际宽高，坐标映射保持自洽，但极低档位（`compact`）下小字号屏幕元素辨识度会相应降低。
