# DR: 年末「年度报告」彩蛋的跨年窗口、只读契约、主题跟随扇形牌组与零依赖导出

Status: implemented

## Problem

在年末为用户提供限时「年度报告（Year in Review）」彩蛋，需要把全年 Token 用量、时间与耗时习惯、费用与省钱效率（缓存复用与错峰闲时）、以及协作峰值（最大蜂群会话、限流高峰日、主力项目）浓缩成可浏览、可分享的年度总结，同时必须满足以下四项架构与体验约束：

1. **限时触发与静默收敛**：彩蛋入口只在每年 `12-01` 至次年 `01-10` 自动出现，次年 `01-11` 起自动隐藏；若目标年份无有效记录则静默不展示，避免打扰日常使用或呈现空白弹窗。
2. **挂载边界与主题一致性**：设置页弹窗（`variant="panel"`）保持纯五页签账单定位（见 [使用习惯洞察卡片决策](2026-12-06-activity-insights-card.md)），年度报告入口只应挂载在全宽大屏（`variant="page"`）且 100% 跟随宿主浅/深色主题系统。
3. **零外部运行时依赖与 Electron 兼容**：[package.json](../../../package.json) 不包含任何 runtime `dependencies`，且功能需稳定运行于 Desktop Electron 与各类浏览器宿主中，不可依赖新开宿主外窗口、外部 CDN、在线字体或重型截图库。
4. **社交分享与隐私脱敏统一**：支持匿名项目名与隐藏金额开关，且应用内交互浏览、图片社交分享与离线存档之间不能出现数据口径或脱敏状态割裂。

## Decision

1. **动态跨年窗口与空数据静默（[src/client/annual-window.ts](../../../src/client/annual-window.ts)、[src/client/AnnualReportButton.tsx](../../../src/client/AnnualReportButton.tsx)、[src/client/TokenUsageSection.tsx](../../../src/client/TokenUsageSection.tsx)）**：
   - `resolveAnnualWindow` 按本地日期执行跨年窗口判定：每年 12 月激活并统计当年 YTD（`01-01` 至当天），次年 1 月 1 日至 10 日激活并统计上一完整日历年（365/366 天），1 月 11 日起返回非激活态。
   - 支持通过 `localStorage` 键 `dsh-token-usage:annual-preview=<year>`（以及 `off`/`false`/`0` 强制关闭）覆盖窗口以供开发与回归验证，并以 `dsh-token-usage:annual-seen:<year>` 按年记录已读状态以控制未读圆点提示。
   - `AnnualReportButton` 仅在 `TokenUsageSection.tsx` 的 `variant="page"` 顶栏最右侧挂载，且仅当目标年存在数据时才渲染入口按钮。

2. **独立只读契约与聚合引擎（[src/wire.ts](../../../src/wire.ts)、[src/annual-report-route.ts](../../../src/annual-report-route.ts)、[src/annual-report.ts](../../../src/annual-report.ts)）**：
   - 在 [src/wire.ts](../../../src/wire.ts) 定义 `ANNUAL_REPORT_PATH`（`GET /token-usage/annual-report`）与 `ANNUAL_REPORT_HTML_PATH`（`GET /token-usage/annual-report/html`）及完整的 `AnnualReportPayload` 契约，不把整年聚合塞入 `/token-usage/stats` 热路径。
   - [src/annual-report-route.ts](../../../src/annual-report-route.ts) 通过 `createAnnualReportRoute` 与 `createAnnualReportHtmlRoute` 提供独立只读路由，复用 [src/stats-route.ts](../../../src/stats-route.ts) 的 `routeRejection` 鉴权及 [src/stats-query.ts](../../../src/stats-query.ts) 的 `loadCostedStats`；支持通过查询参数 `includeExcluded=1` 在当前年度报告浏览与离线 HTML 导出中临时解除全局「不计费供应商」限制，不修改任何全局配置。
   - `computeAnnualReport` 复用既有的 `isCompletedConversationOrCompaction`（过滤 `aux`、失败记录等非主动对话流量）、[src/pricing.ts](../../../src/pricing.ts) 的 `resolveRate`/`costOf`、[src/stats.ts](../../../src/stats.ts) 的 `buildLineageIndex` 与 `sessionProjectName`，一次性产出互不重复的 4 维指标（`overview`、`habits`、`spend`、`workflow`）：涵盖 365/366 天热力图、缓存命中与估算节省、错峰闲时比例与节省、最大蜂群会话（`peakSwarmSession`）、`RATE_LIMIT` 最多日（`peakRateLimitDay`）、主力项目以及确定性 6×9 双段开发者称号（有效请求低于 20 次时归入 `gettingStarted`）。
   - 前后端统一调用共享纯函数 `applyAnnualReportPrivacy` 执行匿名项目（稳定映射为 `Project #1`、`Project #2`… 并将 `rootSessionId` 脱敏为 `session-redacted`）与隐藏金额（金额置 `0`），确保浏览、PNG 导出与 HTML 存档脱敏语义一致。

3. **主题跟随的 4 张扇形牌组（`AnnualReportModal.tsx`）**：
   - 应用内全屏 Modal（`AnnualReportModal.tsx`）采用 GitHub 经典绿 365/366 天活动热力图搭配 DSH 原生语义 CSS 变量（`--dsw-alias-*` 与 `light-dark()`），100% 跟随宿主浅/深色主题切换，不引入硬编码皮肤开关。
   - 4 张零重复内容卡片（总览、习惯、省钱、协作）以扇形弧线牌组排布，支持点击选牌、拖拽切换与键盘方向键导航。

4. **零依赖纯原生 SVG → Canvas 2× 多版式 PNG 导出为主 + 离线 HTML 存档为辅（[src/client/annual-share-svg.ts](../../../src/client/annual-share-svg.ts)、[src/annual-report-html.ts](../../../src/annual-report-html.ts)）**：
   - 图片分享主路径由 `renderAnnualShareSvg` 承担：读取宿主当前 `getComputedStyle` 解析后的主题色，以纯原生矢量 SVG 绘制卡片（严格禁用 `<foreignObject>`、CSS 自定义属性、嵌套 `<svg>` 与外链字体），再通过 `svgToPngBlob` 经离屏 `<canvas>` 2× 光栅化输出高清 PNG；支持用户自选 `grid2x2`（2×2 四宫格横图）、`vertical`（1×4 竖版长海报）或 `single`（当前单张卡片）三种排版，通过 `copyAnnualPng` 写入系统剪贴板（权限受限或不支持时自动降级为 `downloadAnnualPng` 触发下载）。
   - 离线存档辅路径由 `renderAnnualReportHtml` 生成单文件自包含 HTML：内联全部样式、矢量图标、GitHub 绿热力图与扇形交互脚本，零外链资源，并通过 `escapeHtml` 与 `serializeJsonForScript` 对文本及内嵌 JSON（转义 `<`、`>`、`&` 及 `\u2028`/`\u2029`）执行严格 XSS 防护。

## Alternatives considered

- **将年度统计直接挂进 `/token-usage/stats`**：输在污染常规筛选热路径。用户日常高频切换 `1d`/`7d`/`30d` 筛选与轻量轮询，若在 `/token-usage/stats` 附带计算整年 365 天热力图、全量蜂群扇出与限流统计，会无谓放大常规接口延迟与响应体积。
- **提供多套硬编码视觉皮肤/独立暗色开关与土味标签**：输在偏离 DSH 原生视觉与主题体系。独立皮肤体系既无法自动响应宿主主题变化，又会显著增加双语与多态视觉的维护成本。
- **使用 `html2canvas`、`satori` 或 SVG `<foreignObject>` 截图**：输在运行时约束与跨端兼容性。引入第三方渲染库会打破零 runtime `dependencies` 约束；而 `<foreignObject>` 在 Safari 与 Electron 环境下易触发画布污染（tainted canvas）、丢失 CSS 变量或导致字体与布局偏差。
- **仅支持导出离线 HTML 分享**：输在社交传播不便。单文件 HTML 虽适合长期存档与完整交互，但在即时通讯软件与社交平台中无法直接预览传播，因此以 2× PNG 图片导出为主，离线 HTML 作为补充存档。

## Consequences

- **所得**：保持 `package.json` 零新增运行时依赖与插件包轻量离线可用；隔离 `/token-usage/stats` 热路径，日常筛选与高频轮询零性能回退；跨年窗口无需发版即可自动开启与关闭，同时保留 `localStorage` 调试覆盖方便测试验证；应用内扇形视图、多版式 PNG 导出与离线 HTML 存档共享同一 `AnnualReportPayload` 与 `applyAnnualReportPrivacy` 逻辑，指标与脱敏完全对齐。
- **代价**：存在 DOM 扇形 Modal、纯原生 SVG 导出器与离线 HTML 模板三套渲染视图，后续新增或调整年度指标文案与排版时需同步更新三处视图。
- 文档侧的限时展示、清理时点与市场截图顺位见 [DR: 年度报告 README 限时展示与市场截图顺位](2026-12-15-annual-report-readme-seasonal-showcase.md)。
