# DR: 年度报告 README 限时展示与市场截图顺位

Status: implemented

## Problem

年度报告是仅在每年 `12-01` 至次年 `01-10` 出现的限时彩蛋（见 [DR: 年末「年度报告」彩蛋的跨年窗口、只读契约、主题跟随扇形牌组与零依赖导出](2026-12-14-annual-report-easter-egg.md)），但 README 与 dsh-market 仍需要在没有真实用户数据的条件下展示一张有辨识度的预览图。这里有三项彼此牵制的约束：

1. 截图不能使用本机真实年度账本：即使打开「匿名项目名 / 隐藏真实金额」，活跃热力图、费用水平、模型结构与作息分布依然携带个人使用轨迹，且不可复现。
2. 年度报告的入口会在 `01-10` 后自动消失；README 若长期保留功能描述，描述会与产品行为不符。但直接删图又会让市场截图清单丢失这张图。
3. dsh-market 的截图清单最多声明 8 张且只展示前 6 张；需要在不突破上限的前提下确定新图的顺位。

## Decision

- **复用真实计算引擎的确定性年度 Demo 数据**（[scripts/demo-annual-report.json](../../../scripts/demo-annual-report.json)、[scripts/demo-fixture.mjs](../../../scripts/demo-fixture.mjs)）：
  - 用脚本合成的全年记录（公共项目名 `dsh-token-usage` / `deepseek-harness` / … 与四种模型）走真实 `computeAnnualReport` 产出完整 `AnnualReportPayload`，冻结统计窗口为 2026 YTD（`2026-01-01` 至 `2026-12-04`），与现有统计页 Demo 使用的冻结时刻一致。
  - `createDemoResponder` 新增 `handleAnnualReport(rawUrl)`；`--demo` 模式下 [scripts/capture-readme-shots.mjs](../../../scripts/capture-readme-shots.mjs) 的 fetch 拦截器把 `/token-usage/annual-report` 路由到该确定性 payload。年度报告截图只允许 `--demo`（`--real` 直接报错），从而在数据层排除真实年度数据。
  - `annual-report` 作为新 shot 加入采集脚本：在 1660×840、DPR 1.5 视口下打开「用量分析」页顶栏入口，等待 4 张扇形卡片渲染，截取 `modalShell`（1122×812 CSS 像素，输出 1683×1218 PNG）。截图期间用 `visibility: hidden` 临时隐藏 `<body>` 下除弹窗外的兄弟子树，避免半透明 `backdrop` 透出底层看板文字；截图后恢复并在切换语言前关闭弹窗。
  - 中英文产物为 [docs/images/annual-report_zh.png](../../../docs/images/annual-report_zh.png) 与 [docs/images/annual-report.png](../../../docs/images/annual-report.png)，README 使用 `_zh` / 无后缀的成对引用，`alt` 描述 2026 年度总览卡片的指标。
- **README 只做限时展示，明确清理时点**（[README.zh.md](../../../README.zh.md)、[README.md](../../../README.md)）：
  - 在两份 README 新增「限时彩蛋：年度报告」/「Limited-time: Year in Review」小节并内嵌预览图，说明 `12-01` 至次年 `01-10` 的窗口、四张扇形卡片、PNG 版式、离线 HTML 与脱敏开关。
  - 小节前写 HTML 注释记录清理动作：`2027-01-11` 起（2026 年度窗口在 `2027-01-10` 结束）**从两份 README 删除该小节的文字描述和 `<img>` 引用，但保留 PNG 文件、`screenshots.json` 中的声明，以及采集脚本与 Demo 数据**。市场截图之后继续展示该图，不依赖 README 引用；该文档清理属于下一年度窗口前的独立文档提交。
- **市场截图顺位与上限**（[screenshots.json](../../../screenshots.json)）：
  - `docs/images/hero_zh.jpg` 保持第 1 位（长期首图，上一轮已补入），`docs/images/annual-report_zh.png` 放在第 2 位；其后为 `token-usage_zh.png`、`peak-pricing_zh.png`、`global-context-health_zh.png`、`global-quotas_zh.png`、`usage-tab_zh.png`、`pricing-table_zh.png`。共 8 张，符合 `MAX_SHOTS = 8`。
  - 为给 hero 与年度报告腾出位置，`zhipu-plan-usage_zh.png` 与 `opencode-go-plan-usage_zh.png` 从市场声明中移除，但仍在 README 配额小节内展示，文件不删除。

## Alternatives considered

- **用本机真实年度报告截图，打开「匿名项目名 + 隐藏真实金额」后上 README** —— 放弃：真实热力图、活跃天数、时段、模型与 token 分布仍会泄露个人使用习惯，且每次截图结果随数据变化、不可复现。
- **用 annual-report HTML/PNG 导出成品替代应用内截图** —— 放弃：成品图只展示单张导出排版，无法体现扇形牌组、顶部「截至 2026-12-04」窗口状态和底部脱敏/导出工具，README 需要的是功能入口的真实界面。
- **把年度报告描述永久写进 README** —— 放弃：`01-11` 起入口自动隐藏，长期保留描述会误导用户；因此采用「限时描述 + 到点删除文字、保留图片与市场声明」的规则。
- **将年度报告放到 screenshots.json 第 1 位** —— 放弃：首图应长期表达插件核心能力（hero），年度报告是限时内容，第 2 位既紧邻 hero 又保证市场前 6 张能看到它；无需替换长期首图。
- **直接删除超额的两张配额示例图文件** —— 放弃：README 仍需要展示配额面板；只从最多 8 张的市场声明中让位，文件与文档引用保留。

## Consequences

- 所得：年度报告预览图完全来自合成 Demo 数据，可重复采集且不含任何本机真实账本；README 双语文案与图片对齐，dsh-market 前 6 张可将年度报告排在第 2 位；窗口结束后的清理动作有明确日期与保留范围。
- 代价：`scripts/demo-annual-report.json` 是 `AnnualReportPayload` 契约的静态快照，新增/修改年度报告字段时需同步更新该 Demo 数据；`annual-report` shot 仅支持 `--demo`，无法用真实数据重拍；`2027-01-11` 起需要按注释手工删除两份 README 的限时小节（且保持图片与 `screenshots.json` 不变），届时不要恢复年度报告入口本身（窗口逻辑已自动隐藏）。
