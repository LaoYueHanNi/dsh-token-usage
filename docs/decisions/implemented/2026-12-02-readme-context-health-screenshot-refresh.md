# DR: README 与市场截图补充上下文体检、流式估算与子组件说明

Status: implemented

## Problem

0.4.20 与 0.4.21 期间新增了单会话上下文健康监控、全局「上下文体检」汇总视图、自动压缩线学术公式浮层、生成中请求实时输出/滑窗速度估算，以及可独立关闭的配额子组件与 `requestPoolLimit` 配置。两份 README 仍停留在 0.4.14 的账单视图描述：没有 Beta 开关、没有「Token 用量 | 上下文体检」平级切换、没有公式浮层与 streaming `~` 估算说明，市场截图清单也没有全局体检视图。截图仍取自真实 dsh Web 实例，含真实数据目录、用户名、项目名与会话标题，直接发布会造成隐私泄露。

## Decision

- **README 重写**：中英文严格对齐，新增「上下文体检（Beta）」独立章节与「Usage & Cost Dashboard / 会话用量 / 模型性能 / 费用与定价」编号顺延；亮点表补充 Context Health，功能节补充健康胶囊、压缩 ROI 徽章、缓存稳定性/旧工具残留/压缩回本、公式 `T = ⌊min(W·R, W−O−H)⌋` 的悬停/聚焦/点击固定浮层、跨 Preset 策略解析、全局异常复盘与 `contextHealthEnabled` / `requestPoolLimit` 配置示例；配额子组件可独立关闭的说明保留并强调主组件零密钥。
- **新增全局体检截图**：`docs/images/global-context-health_zh.png` 与英文对应图加入正文；`screenshots.json` 在首图之后插入 `global-context-health_zh.png`。现有 `token-usage_zh.png`、`usage-tab_zh.png` 重新采集（会话页需呈现上下文健康卡片与公式浮层），`settings-usage_zh.png`、`pricing-table_zh.png` 与两张配额图本次不重拍。
- **脱敏规则沿用 2026-10-26 方案**：TreeWalker 就地替换文本节点，Windows 盘符路径 → `~/.dsh/token-usage`（正则 `/[A-Za-z]:\\[^\s]*/g`），用户名、侧栏工作区/会话标题、主会话与子会话标题、含 `-qa-` 等敏感项目名 → `••••••`；公开项目名（`dsh-*`、`deepseek-harness`、`model-price-table`、`magpie` 等）保留。左侧工作区与会话列表通过元素级裁剪或整屏裁剪去除，不做矩形涂抹。
- **浮层截图为 body portal**：自动压缩线公式卡片挂载在 `document.body`，采集会话用量图时先点击固定浮层，再截取完整主内容列，禁止使用会裁掉 portal 的局部元素截图（除非同时包含 body 坐标系中的浮层区域）。
- **流程固化为仓库级通用 Skill**：将上述增量调研、双语对齐、跨平台 DOM `TreeWalker` 脱敏、body portal 采集及逐张视觉验收 SOP 固化为 [readme-screenshot-refresh](../../../.agents/skills/readme-screenshot-refresh/SKILL.md) 纳入仓库，供所有维护者共用；Skill 在浏览器驱动（声明访问、JS `evaluate`、截图三项最小能力契约）、裁剪工具（不限于 Windows `.ps1`）与提交策略上全部解耦，不与单一工具、操作系统或个人工作流绑定。

## Alternatives considered

- **用矩形涂抹代替 DOM 替换** —— 放弃：会留下明显痕迹且无法证明全覆盖，DOM 替换产出的图与真实界面一致。
- **只更新文字不换图** —— 放弃：README 中公式浮层与全局体检视图没有对应截图，读者无法按图索骥。
- **为公式浮层单独新增一张市场截图** —— 放弃：市场轮播已有六张图，公式浮层信息密度高但场景单一，并入更新后的会话用量图即可说明。

## Consequences

- 代价：每次界面改版都需重新采集并逐张视觉复核，截图中的占位文本依赖人工约定，没有自动校验。
- 换来：README 功能描述与 0.4.20/0.4.21 的实际界面一致；新增全局体检视图进入市场截图清单；所有图片不含真实路径、用户名、会话标题或敏感项目名。