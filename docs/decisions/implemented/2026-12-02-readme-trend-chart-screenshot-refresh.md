# DR: README 与双语截图随趋势图及单会话布局改版同步刷新

Status: implemented

## Problem

趋势图大改版（[DR: 趋势图升级为分时四色堆叠柱与累计样条自适应，并重构单会话为全宽趋势与底部模型构成带](2026-12-02-trend-chart-stacked-bars-and-session-model-band.md)）落地后，全宽大屏、设置页 Token 用量与单会话用量页签三处界面发生显著视觉与交互升级：分时模式改为四色圆角分段堆叠柱、有效均值虚线与琥珀金费用柱，累计模式改为四色平滑堆叠面积与悬停左亮右暗分区，新增可交互四桶图例、HTML 富卡片 Tooltip 与多日点击下钻 24 小时视图；单会话取消左右分栏，改为全宽趋势卡配合底部内嵌按模型构成带、「时间 | 请求序」横轴自适应折叠以及「含旁路」一键开关。两份 README 仍停留在旧版单线趋势图与左右分栏按模型表的描述，三组对应双语截图（`token-usage(_zh).png`、`settings-usage(_zh).png`、`usage-tab(_zh).png`）亦须成对更新；同时截图来自真实 `dsh web` 实例，含本地路径、账号昵称、会话标题与私人项目名，直接落库会泄露隐私。

## Decision

- **双语 README 严格对齐重写**：同步更新 `README.zh.md` 与 `README.md` 的「核心亮点 / Highlights」、「1. 主列全宽大屏 & 设置统计页 / 1. Full-Width Dashboard & Web Settings Page」和「2. 会话用量页签 & 实时请求池 / 2. Session Usage Tab & Live Request Pool」，完整说明分时四色圆角分段堆叠柱与有效均值虚线、琥珀金费用口径、累计四色平滑堆叠面积与悬停左亮右暗分区/末端微光锚点、可交互四桶图例（单击显隐/双击隔离）、HTML 富卡片 Tooltip、多日点柱下钻 24 小时与「返回原区间 / Back to range」、单会话全宽趋势卡与底部内嵌按模型构成带（单模型 1 行收敛、多模型占比彩条与点击联动高亮）、「时间 | 请求序 / Time | Order」横轴切换与宽度自适应折叠，以及旁路调用默认折叠为基线青色菱形微标并在头部提供「含旁路 / With aux」开关降权展开的交互语义；保持既有章节结构、目录锚点、未改版功能段落及 `screenshots.json` 顺序不变。
- **6 张双语截图刷新范围**：仅针对受本轮改版影响的 3 个界面成对刷新中英文共 6 张截图，并同步修正对应 `alt` 描述：
  - `docs/images/token-usage_zh.png` 与 `docs/images/token-usage.png`（全宽大屏四色堆叠趋势图与五大统计看板）
  - `docs/images/settings-usage_zh.png` 与 `docs/images/settings-usage.png`（设置页内交互式趋势图与五维度统计页签）
  - `docs/images/usage-tab_zh.png` 与 `docs/images/usage-tab.png`（单会话页签全宽趋势卡、底部模型构成带、实时请求池与上下文健康卡片）
  - 未涉及趋势图改版的 `global-context-health(_zh).png`、`pricing-table(_zh).png` 与两张配额图不重复重拍，保留现有资产。
- **自动化单脚本采集与网络层脱敏固化**：废弃多轮手工点击与易被 React 重渲染冲回的 `TreeWalker` DOM 脱敏，新增确定性采集脚本 `scripts/capture-readme-shots.mjs` 并同步精简 [readme-screenshot-refresh](../../../.agents/skills/readme-screenshot-refresh/SKILL.md)：
  - 在真实 `dsh web` 临时工作页签中通过 `window.fetch` 拦截 `/token-usage/stats` 响应 JSON，按白名单（`dsh-token-usage`、`dsh-session-tools`、`deepseek-harness`、`dsh-worktree`、`dsh-claude-style`、`magpie`、`model-price-table`、`dsh-lark`、`ai-test`）就地脱敏 `dataDir`、私人项目名、会话 `title`/`cwd`、`staleTools[].targetSummary` 与 `compactionEvents[].faultFiles`，React 轮询、切页签或切语言均不会反弹；仅对宿主渲染的会话顶栏标题与子会话列做定向标题掩码。
  - 通过 Kimi WebBridge CDP `Emulation.setDeviceMetricsOverride` 锁定固定桌面宽度与 DPR，每次 `Page.captureScreenshot` 前自动隐藏 `#kimi-webbridge-agent-visuals` 消除扩展接管发光边框，并直接按主内容列 / 设置弹窗边界精准截屏，天然避开左侧边栏与账号菜单，无需后置裁图脚本。
  - 脚本自动挑选含上下文体检、多模型构成带与旁路调用的会话，通过 `[data-session-row]` + `Ctrl+Click` 跳转并切换「请求序 / Order」及固定自动压缩阈值公式浮层；双语采集完毕后自动恢复视口、还原原始界面语言并关闭临时工作页签；随后仍对 6 张成图做一次性并行视觉验收。

## Alternatives considered

- **继续使用多轮 Agent 手动点击 + DOM `TreeWalker` 脱敏 + 后置裁图** —— 放弃：6 张图需几十轮往返耗时极长，且 React 轮询或切页后 DOM 脱敏容易反弹、后置像素裁图易受窗口宽窄影响。
- **脱离宿主独立搭建静态渲染台离线出图** —— 放弃：需反向复刻 `dsh web` 暗色主题变量、弹窗壳与导航图标，极易出现样式失真与壳体偏差，维护成本远高于直接驱动真实 `dsh web`。
- **仅修改 README 文案而不重拍三组 6 张截图** —— 放弃：趋势图形态与单会话全宽模型构成带属于核心可视化升级，旧截图中的单色折线与左右分栏会直接误导读者。
- **借本轮改版重拍仓库全部 16 张配图** —— 放弃：全局上下文体检、定价表弹窗与配额面板在本轮未做视觉改动，全量重拍会引入无意义的二进制提交增量。
- **为多日下钻态或「含旁路」展开态新增市场轮播截图** —— 放弃：`screenshots.json` 维持 6 张核心 showcase 数量，新增交互以双语文字说明并在现有三对截图中体现主界面即可。

## Consequences

- **代价**：`scripts/capture-readme-shots.mjs` 依赖运行中的本机 `dsh web` 与 Kimi WebBridge 扩展，若宿主弹窗/设置 DOM 结构发生破坏性变更需同步维护脚本中的定位选择器；成图后仍保留 1 轮并行视觉复核。
- **所得**：全量 6 张中英文高清实机截图压缩至单条命令约 35 秒（单图重拍约 9 秒），画质、宽度比例、脱敏一致性与零发光边框均有确定性保障；中英文 README 与趋势图改版后的真实 UI 保持严格一致。
