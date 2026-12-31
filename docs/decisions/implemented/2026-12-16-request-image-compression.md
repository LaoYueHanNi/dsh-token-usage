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
2. **三档内置预设（含按原图比例动态收紧、前置格式/BPP 过滤与后置最小收益回退）+ 可选组合层覆盖**：
   - `compact`（省流）：长边 ≤ 1024px，目标 `min(150 KB, 原图 × 45%)`，硬上限 250 KB，后置最小收益门槛 `>= 10%` 且 `>= 16 KB`；
   - `balanced`（均衡，默认）：长边 ≤ 1280px，目标 `min(250 KB, 原图 × 60%)`，硬上限 400 KB，后置最小收益门槛 `>= 15%` 且 `>= 16 KB`；
   - `quality`（高清）：长边 ≤ 1568px，目标 `min(450 KB, 原图 × 75%)`，硬上限 700 KB，后置最小收益门槛 `>= 20%` 且 `>= 16 KB`；
   - **为何引入按原图比例收紧**：DSH 原生质量阶梯为 `[85, 75, 60]` 且采用「首个 `<= imageTargetBytes` 即停」策略；对于本就小于固定绝对上限的图表/UI 截图 PNG（例如 `1440×1480` 仅 `167 KB`），仅用固定 `250 KB` 目标会导致编码器在 `q=85` 即满足上限而停止，甚至出现 PNG→JPEG 反向膨胀。结合原图字节比例收紧后，重编码会顺阶梯下探至 `q=75 / q=60`（且同一附件 `ref.bytes` 恒定，不破坏 Prompt Cache）；
   - **前置格式与像素字节密度（BPP）免压过滤**：仅在未触发缩放（`!needsResize`）且 `ref.bytes <= policy.targetBytes` 时对 `targetByteRatio` 收紧做前置拦截——① `image/jpeg` / `image/webp` 等已有损格式直接跳过比例收紧，避免二次有损压缩；② 无损格式按与后置门槛联动的小图底线 `max(32 KB, ceil(minSavedBytes / (1 - targetByteRatio)))`（即 `compact: 32 KB`、`balanced: 40 KB`、`quality: 64 KB`）与像素字节密度 `bpp = ref.bytes / (width * height) < 0.12`（约 `< 1 bit/px`，典型如大面积纯色/高文字密度的紧凑 UI 截图 PNG，例如 `1280×720` 的 `77 KB` 截图）跳过比例收紧，保留绝对 `policy.targetBytes` 上限让宿主零重编码原图直通且不落盘磁盘副本；
   - **后置最小收益回退与进程内有界回退 LRU**：在原图满足路由原始宽高与 `maxImageBytes` 硬上限、且宿主未走零重编码原图直通时，将防反向膨胀升级为「比例 + 绝对字节」双重最小收益门槛（`savedBytes < minSavedBytes || savedRatio < minSavingsRatio`，自然涵盖反向膨胀与 0 节省）：不达标则回退请求零重编码原图直通版本且不写入 `image-compressions.jsonl`，同时将 `(attachmentId, tighter, 收益阈值)` 记入 500 容量的进程内有界 LRU（随 `ctx.effect` dispose 清空），使同进程后续重发轮次跳过低收益副本的冗余读盘；该缓存仅作纯函数结果记忆且查表前严格复核路由硬上限，跨进程重启输出仍逐字节一致。回退读盘期间遇到 `signal.aborted` 直接重新抛出中止错误，非中止错误记录告警后安全降级；
   - 保留 `maxLongEdge` / `targetBytes` / `maxBytes` 可选配置覆盖（显式指定 `targetBytes` 时同步停用内置比例收紧与预设最小收益门槛，仅保留防反向膨胀与 0 节省保护，尊重用户绝对值设定），UI 保存仅读写 `enabled` 与 `preset` 并保留用户层已有的高级数值字段。
3. **独立于「上下文体检」**：
   - 在 [TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx) 的 Beta 区块内以虚线分隔为独立子块，用户可在不开启「上下文体检」与主动压缩的前提下单独启用图片压缩；仅随 `token-usage-context-health` 子组件整体停用而关闭。
4. **对话过程显式感知与独立持久化台账（仅写 `image-compressions.jsonl`，绝不写宿主会话事件）**：
   - 通过 `llm/stream` pass-through waterfall 配合 `AsyncLocalStorage` 将当前 `sessionId`、`turn`、`step`、`provider`、`model` 及每张图片的来源角色（`user` / `tool`）透传至 `readImageRequest`；当图片实际发生体积缩减时，同步通过 [image-compression-log.ts](../../../src/context-health/image-compression-log.ts) 写入插件数据目录独立台账 `<dataDir>/image-compressions.jsonl`（纳入 `migrate.ts` 迁移白名单，物理隔离于记账分片 `usage-*.jsonl`），并在启动时从台账预热最近 500 个活跃会话至有界 LRU 内存集合，避免进程重启后将已压缩过的历史图片重复记为 `kind: 'compressed'`。
   - **禁止向宿主 `Session` 日志写入自定义事件**：由于 DSH 宿主 `dsh-session-store` 的 `snapshotAppend()` 会静默丢弃 `opts.ignorable`（且未开放第三方插件写入 `ignorable: true` 持久化事件的公共 API），落盘的未知事件会在重开会话时触发 `dsh-session-persistence` 拒载整份历史日志。因此插件彻底停止调用 `session.append('token-usage/image-compressed', ...)`。
   - **前端零额外轮询驱动**：`fields=chip` 响应按主会话自身读取台账并按 `attachmentId` 去重保留最新一条，附带在可选字段 `imageCompressions` 上（无压图时省略字段）；`CostPill` 收到 `fields=chip` 响应时通过 `publishSessionImageCompressions()` 写入轻量模块级缓存，驱动 `ImageCompressionPill` 与明细浮层；同时保留 `ImageCompressedNodeView` 与事件流订阅仅用于只读兼容历史上已修复的 `ignorable: true` 事件。
   - **历史坏会话精准自愈**：新增 [session-log-repair.ts](../../../src/context-health/session-log-repair.ts) 在 `token-usage-context-health` 启动时幂等执行——仅依据 `image-compressions.jsonl` 中的 `sessionId` 集合定位候选会话（台账为空时零磁盘访问），仅对缺失 `ignorable: true` 的 `token-usage/image-compressed` JSONL 行补齐标记并保持其他行逐字符不变，修改前备份一次 `.pre-ignorable-repair.bak`，并通过同目录临时文件 + `rename` 原子替换（支持 `.zstd` 与纯文本 `.jsonl`）。
   - **压缩前后对比预览（2027-01-01 增补）**：首次压缩的压缩字节会额外落盘到 `<dataDir>/image-previews/`，台账新增可选 `originalMediaType` 字段，并由受准入保护的预览路由按 `(sessionId, variantId)` 提供原图/压缩图对照；旧记录仍可从 DSH 缓存回退。详见 [DR: 请求图片压缩明细增加压缩前后对比预览](2027-01-01-image-compression-comparison-preview.md)。

## Alternatives considered

- **在 `llm/stream` waterfall 中拦截并重写请求消息**：DSH 的 `llm/stream` 入参 `options` 已被 `deepFreeze` 且 `next()` 为无参回调，插件无法通过 `next()` 向底层 adapter 传递改写后的 `messages`，除非完全接管底层 HTTP 发送，侵入性与维护成本过高。
- **在 `attachments.saveImage` / `tools/post-execute` 入库前直接压缩**：会直接覆盖持久化对象，导致 Web UI 通过 `attachments.readImage()` 渲染历史记录时原图变模糊；同时无法压缩已有历史会话里的旧大图。
- **在插件内自行引入 `sharp` 等原生图像处理库**：会打破本插件零 runtime 依赖的轻量分发约束，带来跨平台二进制构建与版本冲突风险；复用 DSH 原生 `readImageRequest` 既零依赖又能共享原生 `variantId` 磁盘缓存与并发去重。
- **单靠提高绝对体积底线或依赖轮次状态做免压**：单靠死卡绝对字节数（如原 `64 KB`）既会误压 `77 KB` 但本已高度紧凑的大面积 UI 截图，又会放过 `40–64 KB` 中仍有可观压缩空间的高密度小图；若引入重发次数、会话轮次等运行时状态决定是否压缩，则会破坏同一图片跨轮次的字节一致性与模型 Prompt Cache。因此改用纯基于 `(ref, target, policy)` 的格式/BPP 前置过滤与后置最小收益回退，再配进程内纯记忆化 LRU 消除重复读盘。
- **挂在 `contextHealthEnabled` 总开关之下**：图片压缩解决的是网络带宽上传瓶颈，与上下文健康体检/主动压缩模型正交，强绑定会迫使只需要省流提速的用户开启额外诊断与扫描逻辑。

## Consequences

- **所得**：
  - 零新增 runtime 依赖，约百行核心代码覆盖用户上传、工具/模型截图与历史会话旧图等全部来源。
  - Web UI 历史图片走 `readImage()`，原图完全无损。
  - 压缩参数仅取决于 `(ref, target, policy)` 且命中 DSH 原生 `variantId` 磁盘缓存，跨轮次输出逐字节一致的 base64，不破坏模型厂商的 Prefix Cache 与 Anthropic `prefix-binding` 签名校验。
- **代价与约束**：
  - 强依赖宿主 `ctx.attachments.readImageRequest`（DSH `v0.3.0-rc.1+`）；在更老版本或未提供该方法的宿主中仅静默降级不生效。
  - 停止写入宿主会话事件后，新压图会话不再在对话消息流中插入 `ImageCompressedNodeView` 过程行，改由输入栏「已压图」药丸与单会话趋势图锚点承接；历史会话若仍含缺失 `ignorable: true` 的旧事件，由启动自愈模块自动按台账修复。
  - 若运行环境 Node 版本不支持内置 `node:zlib` zstd（早于 Node 22.19），自愈模块会安全跳过 `.zstd` 文件并记录告警，不影响插件启动与正常使用。
  - 会话中途开启/关闭开关或切换压缩档位会改变后续请求的图片编码结果，触发一次预期内的前缀缓存刷新（已在设置提示中说明）。
  - `computer-use`（CUA）截图阶段同样调用 `readImageRequest` 进行坐标空间对齐；由于 `tightenImageRequestTarget` 保持等比缩放且 CUA 与模型句柄均读取返回的实际宽高，坐标映射保持自洽，但极低档位（`compact`）下小字号屏幕元素辨识度会相应降低。
