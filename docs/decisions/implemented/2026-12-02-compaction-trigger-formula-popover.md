# DR: 自动压缩线计算公式悬浮说明卡片与阈值比例透传

Status: implemented

## Problem

在单会话「上下文占用与健康」卡片中，进度条上方仅展示压缩触发点的最终结果（例如 `自动压缩线 599K (57%)`）且标签设为 `pointer-events: none`。当模型拥有较大上下文窗口（如 1M）但同时配置了较大的 `maxTokens` 输出预留或自定义 Preset / `modelPolicies` 策略时，自动压缩线往往显著低于默认的 80%，用户难以直觉理解该数值的推导来源，也分不清进度条右侧压缩缓冲与输出预留两段斜纹区分别对应哪个参数。

此外，此前 `ContextCompositionSnapshot` 仅透出 `contextWindow`、`compactionTriggerTokens`、`compactionHeadroomTokens` 与 `outputReserveTokens`，未携带实际生效的 `thresholdRatio`，客户端无法在自定义预设场景下准确还原公式代入过程。

## Decision

1. **线缆字段与单一真源分解函数**：
   - 在 `src/wire.ts` 的 `ContextCompositionSnapshot` 中新增可选字段 `compactionThresholdRatio?: number`，由 `src/context-health-service.ts` 填入该会话实际解析出的 `thresholdRatio`（向后兼容未携带该字段的旧快照或夹具，缺省按 `0.8` 解释）。
   - 在 `src/context-health.ts` 中抽取纯函数 `explainCompactionTriggerTokens`，返回完整中间量（`ratioLimit`、`remainingBudget`、`minSaneBudget`、`usedSmallWindowSafeguard`、`winningBranch`、`effectiveTriggerTokens`）；`computeCompactionTriggerTokens` 改为直接委托该函数，确保服务端计算结果与客户端代入展示共享同一套算术逻辑。
2. **自动压缩线紧凑学术公式悬浮卡片**：
   - 将 `ContextHealthCard.tsx` 中的 `自动压缩线` 标签升级为可交互按钮（`cursor: help` + 虚线下划线），支持鼠标悬停、键盘聚焦与点击锁定，按 `Escape` 或点击外部区域关闭，并通过 `createPortal(..., document.body)` 挂载浮层并基于视口边界自动防裁剪、上下翻转。
   - 浮层按极简三段式结构展示（最小宽度 `400px`，随代入算式宽度自适应至最多 `560px`，窄屏贴边限宽）：
     1. 学术风格公式 `T = ⌊ min(W · R, W − O − H) ⌋`（仅在触发小窗口 15% 保护时附一行脚注说明简化为 `T = ⌊W · R⌋`）；
     2. `W` / `R` / `O` / `H` 四个大写参数的单行简短通俗说明与右对齐当前数值；
     3. 等号对齐的实际数字代入推导式，高亮实际起作用的较小项并给出最终阈值结果（若快照存在外部覆盖或旧后端缺失比例字段导致结果与公式不同，额外附一行「实际采用」提示）。

## Alternatives considered

- **直接复用 `@deepseek-ai/dsh-client-ui-primitives` 的 `<Tooltip>` 渲染多行纯文本**：输在可读性与信息层次。`<Tooltip>` 的 `label` 仅接受纯字符串，无法呈现数学斜体公式、对齐的参数表与代入算式高亮，也不便于用户把鼠标移入卡片内细读。
- **使用长段落中文自然语言公式与多卡片分支说明**：输在阅读负担与垂直占用。实机验证时浮层高度超过 600px，遮挡大量正文且扫读效率低；改用大写字母学术记法 + 单行参数说明 + 等号对齐代入推导后，高度压缩至一半以内且一眼可读。
- **将公式与参数解释直接平铺或折叠在卡片正文内**：输在首屏信息密度。卡片正文已有进度条、三张 KPI 卡、可折叠三轴诊断与旧工具列表，再增加常驻说明区会挤占主要诊断视野；将说明就地挂在 `自动压缩线` 标签上可实现零常驻干扰、按需即看。
- **不改 wire 结构、前端固定按 `0.8` 展示 `thresholdRatio`**：输在准确性。自从落地[跨 Preset 隔离域与多级优先级的压缩策略解析](./2026-12-01-preset-scoped-compaction-policy-resolution.md)后，各 Preset 与 `modelPolicies` 可自定义 `thresholdRatio`，前端硬编码 `0.8` 会导致代入算式与真实触发线自相矛盾。

## Consequences

- **所得**：用户将鼠标悬停在 `自动压缩线` 上即可在极紧凑浮层内一眼看清数学公式、四个参数的单行通俗含义与当前值、以及当前会话真实数字代入后的推导过程；前后端共享单一真源纯函数，不新增运行时依赖。
- **代价**：`ContextCompositionSnapshot` 增加了一个可选数值字段；`ContextHealthCard.tsx` 自行维护了一个轻量 body-portal 悬浮卡片定位与悬停桥接逻辑以承载结构化数学排版。
