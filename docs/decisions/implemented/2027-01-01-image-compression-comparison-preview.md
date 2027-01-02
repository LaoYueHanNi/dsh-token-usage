# DR: 请求图片压缩明细增加压缩前后对比预览

Status: implemented

## Problem

请求图片压缩明细浮层只展示每张图压缩前后的字节数与发送次数，用户看不到压缩后的实际观感。面对「117 KB → 68 KB」这类数字，用户无法判断压缩是否影响截图文字、表格线条等关键信息的可读性，容易怀疑「压得太多」而不敢开启或继续使用压缩功能。需要一个从明细条目直达的预览入口，让用户在相同显示尺寸下肉眼对比压缩前后的清晰度。

## Decision

1. **明细条目增加「对比」入口，打开原生 `<dialog>` 对比预览**（[ImageCompressionCompareDialog.tsx](../../../src/client/ImageCompressionCompareDialog.tsx)）：
   - 每个压缩项在体积信息右侧提供一个紧凑的「对比」按钮；点击后关闭明细浮层并打开 `压缩前后对比` 模态框。
   - 默认「并排」：左右两栏放在等宽等高、相同显示框内（`object-fit: contain`），避免因压缩图分辨率更小、显示尺寸不同而把画质差异误判为清晰度下降；每栏标题展示该侧的尺寸与字节数。
   - 可切换到「滑动」：两张图以同一显示尺寸完全重叠，拖动分割线（或聚焦后按方向键）揭示左侧原图、右侧压缩图，用于对照同一区域的文字细节。
   - 工具栏右侧提供「全屏」开关（`aria-pressed`，进入后变为「退出全屏」）：把弹窗扩为铺满视口的放大布局，并排/滑动两种模式都获得全部剩余空间。该效果仅限页面内的视口铺满，不调用 `requestFullscreen()`，不触发浏览器 F11 式全屏；按 Esc 先退出放大布局，再按一次才关闭弹窗。
   - 解释性文案收敛到标题右侧的 `?`（复用 `HoverHint`）；图片加载失败时对应位置常驻显示「预览不可用，原图或压缩缓存可能已被清理。」。
2. **对比数据来源：原图走 DSH 附件服务，压缩图走插件自有副本并兼容旧缓存**（[image-compression-preview.ts](../../../src/context-health/image-compression-preview.ts)）：
   - 原图：由 `image-compressions.jsonl` 记录重建 `ImageAttachmentRef`，通过 `ctx.attachments.readImage(ref)` 读取并校验；旧记录缺少原图媒体类型时，从 `imageHostPath` 指向的宿主附件对象读取并按文件头嗅探格式。
   - 压缩图：`mountRequestImageCompression` 在首次压缩（`kind: 'compressed'`）且拿到 `data` 字节时，额外原子写入 `<dataDir>/image-previews/<variantId sha256>`（无扩展名，文件名即 64 位十六进制哈希；幂等，已有则保留内容并刷新 mtime 以保鲜跨会话复用热图）；不重新调用 `readImageRequest`，因此不依赖预设或编码器的当前状态。
   - 有界自动滚动清理：`image-previews/` 实行自动有界淘汰（默认保留 30 天 TTL、总容量上限 100 MiB、文件数上限 500，同时回收超过 1 小时的崩溃遗留 `.tmp` 文件，绝不触碰未知用户文件）；启动时后台执行一次并纳入 `flushLogs()` 等待链，运行期写入新预览按目录节流（每 8 次新写或间隔 60 秒）触发并保护刚写入的 `variantId`，确保目录迁移前所有写入与清理均已静止。
   - 旧记录（升级前产生，无插件副本）回退读取 DSH 可丢弃缓存 `<dshHome>/cache/attachments/request-images/<2位>/<variantId hash>`（由 `imageHostPath` 向上推导同一 DSH home）；读不到时返回不可用。
   - 压缩日志记录新增可选字段 `originalMediaType`（原附件媒体类型），读取旧行时兼容缺省；历史事件解码与 `SessionImageCompressionSummaryItem` 不变。
3. **受控的预览路由**（[image-compression-preview-route.ts](../../../src/image-compression-preview-route.ts)，路径常量 `IMAGE_PREVIEW_PATH` 位于 [wire.ts](../../../src/wire.ts)）：
   - `GET /token-usage/image-preview?sessionId=&variantId=&kind=original|compressed`，只允许 GET，校验参数长度与 `kind` 取值。
   - 沿用其他插件路由的 `routeRejection`（宿主 `connection` 准入 + 同源栅栏）；只有 `(sessionId, variantId)` 命中台账记录时才继续读取，路由不能当作任意附件读取器或路径探测接口。
   - 成功响应带图片媒体类型、`content-length`、`x-content-type-options: nosniff` 与 `private, max-age=31536000, immutable`；失败响应不缓存（400/404/500/405）。
4. **预览目录随数据目录迁移**：[migrate.ts](../../../src/migrate.ts) 的复制与清理阶段纳入 `image-previews/<64位十六进制>` 文件（沿用备份目录的相对路径复制模式），迁移后源目录的预览文件夹在清空后移除；未被识别的用户文件保留在原处。

## Alternatives considered

- **只在明细中展示压缩图或提供下载**：用户需要的是「压得是否还能看清」的并排/同区域对照，单张缩略图或下载后另行打开无法在一个界面里完成判断。
- **预览时重新调用 `attachments.readImageRequest` 生成压缩图**：需要原始 tightened target 与当时的策略，且规则变化会重新编码，不能保证展示的就是当时随请求发送的那一版；插件副本是字节级记录。
- **完全依赖 DSH 的 request-images 磁盘缓存**：DSH 可随时清理缓存，历史压缩记录会失去预览；且需要把 DSH 内部缓存布局作为唯一契约。因此把它降为旧记录的兼容回退。
- **把预览图内嵌进 `fields=chip`/明细 JSON（data URL）**：会放大常驻轮询响应体；按需请求两个独立图片 URL 更轻，且浏览器可缓存不可变内容。
- **并排时各自按原始分辨率展示**：原图比压缩图大会让两者显示尺寸失衡，看起来「压缩后更模糊」的错觉反而增强。统一显示框配合可切换的滑动对照更公平。
- **调用浏览器 Fullscreen API（F11 式全屏）**：会隐藏浏览器界面并触发真正的监视器全屏，用户已明确否决；且可能被宿主或浏览器拒绝、难以在不同载体中稳定表现。弹窗内部铺满视口已能利用页面内的全部空间，行为稳定且可测。

## Consequences

- 代价：
  - 首次压缩多一次压缩字节副本写入 `image-previews/`（压缩后大小，通常几十到几百 KB），按 30 天 TTL / 100 MiB / 500 文件自动滚动淘汰最旧预览（仅保留近期对比缓存，避免长期无限增长与拖慢迁移），迁移和手动备份会一并携带当前留存文件。
  - 打开对比弹窗会按需发起两个带准入的图片请求；不可用（文件被清理/旧记录无缓存）时只能回退提示。
  - 对比预览仅在压缩明细有记录时可用；聊天界面的原图展示链路保持不变。
- 换来：
  - 用户可直接在压缩明细中核对压缩前后的文字/信息可读性，不必离开对话或下载文件。
  - 放大对比只改变弹窗内部布局，不进入浏览器全屏，也不影响浏览器窗口或标签页状态。
  - 不引入新的原生依赖、不写宿主会话事件、不改变模型请求内容与台账记账边界。
  - 路由只读取台账已记录的 `(sessionId, variantId)`，并通过附件服务获取原图，保持与其它插件路由一致的准入与同源防护。

## Related

- [DR: 请求图片压缩拦截与台账](2026-12-16-request-image-compression.md)
