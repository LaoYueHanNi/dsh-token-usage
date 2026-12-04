# DR: 引入确定性黄金 Demo 数据集并刷新全量 DeepSeek 峰谷双语 README 截图

Status: implemented

## Problem

在 DeepSeek V4 工作日峰谷分时、法定节假日全天闲时、会话超薄总览带、模型构成条以及输入栏实时峰谷药丸等多项特性连续落地后（详见 [DR: 峰谷定价全链路展示、双色趋势图与实时请求池](2026-12-03-peak-offpeak-trend-pool-pill.md)、[DR: 用量视图 Bento KPI 与 Token 构成](2026-12-03-usage-view-bento-kpi-and-token-mix.md)），仅拦截并脱敏真实宿主的 `/token-usage/stats` 存在三类结构性缺陷：

1. **真实记录不稳定且常缺峰谷特征**：采集时刻若恰逢周末、节假日或非峰时，输入栏药丸和趋势图阴影难以同时覆盖峰/谷双色柱、跨时段错峰省钱与转谷倒计时等核心卖点；真实旁路请求数或跨天多模型比例也随当前环境波动。
2. **缩放与视口坐标错位导致裁切**：先前 `capture-readme-shots.mjs` 在 `Emulation.setDeviceMetricsOverride`（锁定 CSS 1660px、DPR 1.5）下仍将 CSS bounding rect 乘以 `scaleX/scaleY`（Windows 125% 缩放时为 0.8），导致右缘持续被裁去约 20%；侧边栏折叠过渡或聊天正文字母亦容易残留在 `usage-tab` 与 `composer-pill` 背景中。
3. **新增旗舰场景缺少可视化截图**：仓库缺少专门呈现**费用卡「峰 XX% / 错峰可省」拆解浮窗 + 北京时间峰时阴影**以及**输入栏实时峰谷药丸弹窗**的独立截图。

## Decision

- **新增确定性黄金 Demo 数据源（`scripts/demo-fixture.mjs`）与 `--demo` 默认模式**：
  - 将客户端 `window.Date` 冻结于 `2026-10-30T10:42:00+08:00`（周五北京时间上午峰时，`12:00 转谷 · 剩 1h 18m`），通过 `window.fetch` 拦截 `/token-usage/stats`、`/token-usage/context-health` 与 `/token-usage/config`，注入全量可核算且零私人信息的黄金展示账本（30 日全量 4,951 reqs / ¥474.71 / 峰时占比 47%、DeepSeek V4 Pro & V4.1-Flash 等开源示例工程与模型、完整旁路费用 `aux.cost`、以及含 48 请求 / 3 根峰谷边界双色柱 / 2 条北京时间峰时背景带 / 压缩回本与工作集缺页审计的单会话数据集）。
  - 保留 `--real` 开关以兼容针对真实本机数据的实时采集，但默认开启 `--demo` 以确保任何人随时跑出的双语 12 张图数值一致、绝对零隐私泄露。
- **修正 `scripts/capture-readme-shots.mjs` 视口几何与隔离策略**：
  - 移除多余的 `scaleX/scaleY` 缩放换算，直接传 1:1 CSS 像素坐标给 CDP `Page.captureScreenshot`。
  - 保持左侧边栏处于稳态展开（消除展开/折叠动画抖动），主对话列与图表按 `[data-sidebar-scrollport]` 右缘对齐定宽裁切。
  - 修复对话栏费用药丸对话框选择器（`aria-label="用量明细"` / `"Usage details"`），在采集 `composer-pill` 时基于侧边栏右缘递归隐藏主列中非弹窗且非底部 22px 状态条的一切聊天消息节点（兼容 `display: contents`），截取完在 `finally` 块无损恢复。
- **全量刷新 6 组共 12 张中英文截图并同步文档与市场清单**：
  - 成对生成并视觉验收 `token-usage{_zh,}.png`、`settings-usage{_zh,}.png`、`usage-tab{_zh,}.png`、`pricing-table{_zh,}.png`、`peak-pricing{_zh,}.png`、`composer-pill{_zh,}.png`。
  - 在 `README.zh.md` 与 `README.md` 第 5 节（DeepSeek 峰谷定价与模型计费）按对称排版嵌入 `peak-pricing`（全宽）、`composer-pill`（348px 原比例居中特写）与 `pricing-table`（全宽）。
  - 将 `docs/images/peak-pricing_zh.png` 加入 `screenshots.json` 第二顺位。
  - 同步更新 `.agents/skills/readme-screenshot-refresh/SKILL.md`，沉淀 `--demo` / `--real` 双模式流程、Windows Kimi WebBridge 保活方案、CDP 1:1 CSS 像素裁切及 `display: contents` 背景隔离规范。

## Alternatives considered

- **继续仅依赖 `--real` 采集真实本机数据并靠人工挑选/等待工作时段重拍** —— 放弃：无法在非峰时或缺少合适多模型/压缩会话时复现完整 DeepSeek V4 峰谷效果，且难以杜绝私人会话标题或未覆盖分支名从宿主聊天区渗透进浮窗背景。
- **脱离 `dsh web` 自建 Vite 静态画板离线出图** —— 放弃：会丢失真实宿主容器边框、顶部选项卡、输入栏状态条与深色主题 token 变量；在真实 `dsh web` 中注入 Demo fetch 响应既保持 100% 真实 DOM/样式渲染，又能完全掌控展示数据。
- **仅通过图像裁剪或涂黑处理 `composer-pill` 左上角聊天文本** —— 放弃：手工 PS/脚本涂抹破坏原生渐变背景与阴影边缘；在 DOM 层按几何锚点精准隐藏无关子树能在原生抗锯齿背景上零瑕疵出图。

## Consequences

- **代价**：`scripts/demo-fixture.mjs` 内字段需随 `src/wire.ts` API 结构演进同步维护（如 `UsageSummary`、`AuxSummary`、`SessionContextHealthSnapshot` 字段变更时应同步校验 Demo 数据生成与账本和值一致）。
- **所得**：一条命令即可在任意时刻、任意时区 100% 复现高密度、中英严格对称的 12 张全链路实机截图（含全宽大屏、设置页、单会话视图、峰谷对比看板、实时定价表及 1:1 清晰度的输入栏峰谷药丸特写），彻底消除私人仓库名/对话内容泄露与桌面缩放裁切问题。
