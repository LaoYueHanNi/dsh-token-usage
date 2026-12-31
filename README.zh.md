<div align="center">

<img src="./icon.svg" width="64" height="64" alt="dsh-token-usage 图标" />

# dsh-token-usage

**面向 [DeepSeek Harness (dsh)][dsh] 的 Token 用量统计、峰谷计费、模型测速、上下文体检与多厂商配额监控插件。**

<p>
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="awesome · DSH plugin" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/v/%40laoyuehanni%2Fdsh-token-usage?color=cb3837" alt="npm version" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/dm/%40laoyuehanni%2Fdsh-token-usage?color=0ea5e9" alt="npm downloads" height="20" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.4-6366f1" alt="dsh >= 0.3.0-rc.4" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/dsh-token-usage" alt="MIT License" height="20" /></a>
</p>

**简体中文** · [English](./README.md)

[快速安装](#安装) · [核心功能](#核心功能) · [供应商配额](#供应商配额与订阅额度总览) · [峰谷定价](#5-deepseek-峰谷定价与模型计费) · [配置](#配置) · [本地开发](#开发)

</div>

<p align="center">
  <img src="docs/images/hero_zh.jpg" alt="dsh-token-usage — 面向 DeepSeek Harness 的一站式 Token 用量分析、峰谷计费、上下文体检与多厂商配额监控插件" width="100%" />
</p>

---

## 核心亮点

| 能力 | 一句话说明 |
| --- | --- |
| **DeepSeek 峰谷与节假日计费** | 按北京时间（UTC+8）与法定节假日日历核算 DeepSeek V4 工作日峰谷与周末/节假日全天闲时，含错峰省钱测算与输入栏实时倒计时。 |
| **全宽大屏 & 设置统计页** | 按项目、模型、会话、供应商、运行开销 5 维度统计，配四色堆叠趋势图、使用习惯卡片、6 维度 CSV 导出及 390px 窄屏适配。 |
| **账单分享图 & 年度报告** | 按区间生成 2× PNG 单模板账单分享图（总 Token 主角、Top 5 模型、隐藏真实金额与匿名项目名），岁末限时开放 4 卡年度报告。 |
| **消费预算、排费与倍率** | 按 CNY / USD 设定全局与按供应商日/月预算及可选超支拦截；包月供应商支持一键排费或配置自定义折扣倍率。 |
| **主动消息提醒** | 在峰谷切换前、预算阈值越线及前缀缓存命中率坍塌时发送轻提醒，按周期去重、支持今日静音与跨标签页同步。 |
| **会话用量 & 右栏停靠** | 对话内独立「用量」页签，支持缩到右侧栏边聊边看，含实时请求池（状态速筛）、流式吐字估算与主/子会话钻取。 |
| **上下文体检（Beta）** | 独立子组件（默认关闭）：5 桶上下文构成、超龄工具与 MCP 重读量排行、可选请求图片压缩、压缩回本测算及主动压缩协同。 |
| **云端定价 & 模型测速** | 自动同步 [model-price-table](https://github.com/LaoYueHanNi/model-price-table) 价格表、支持本地别名关联，并统计输出速度（总速度 / 解码速度可切换的 tok/s）、TTFT 与耗时。 |
| **多厂商配额监控** | 输入栏与「订阅额度」总览支持智谱 GLM、Kimi、MiniMax、小米 MiMo、阶跃星辰、OpenCode Go、DeepSeek、硅基流动、OpenRouter、Sub2API、New API 及 Magpie 等 19 家额度与余额。 |
| **Agent 只读自查工具** | 可选热开关启用 `token_usage_stats`（默认关闭、零额外开销），让 Agent 在对话内查询用量、费用与预算。 |

---

## 安装

需要 **dsh `0.3.0-rc.4`** 及以上版本（兼容 0.3.x 与 0.4.x 预发布/正式宿主）。

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

> [!TIP]
> 执行 `add` 会自动挂入 profile，首次启动自动补齐历史会话记录。

```sh
# 更新插件
dsh plugin --profile web update @laoyuehanni/dsh-token-usage

# 移除插件（$DSH_HOME/token-usage/ 历史数据会保留）
dsh plugin --profile web remove @laoyuehanni/dsh-token-usage
```

<details>
<summary>Alpha 预览通道 & 旧版 <code>github:</code> 升级说明</summary>

**Alpha 预览通道**（切换版本后需重启 DSH）：

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@alpha
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@latest
```

**从旧版 `github:` 直装（≤ 0.3.7，包名 `dsh-token-usage`）升级**：先移除旧包名再从 npm 重装，历史数据完整保留。

```sh
dsh plugin --profile web remove dsh-token-usage
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

</details>

---

## 核心功能

### 1. 主列全宽大屏 & 设置统计页

- **多维看板与使用习惯**：侧栏「用量分析」与「设置 → Token 用量」共用日期、项目、模型与**供应商**筛选及 `1d`/`7d`/`30d` 快捷切换（供应商行亦可一键筛选），覆盖按项目、模型、会话、供应商、运行开销 5 个维度（**Ctrl+点击**会话直达对话）；会话/模型/项目长列表在条目 ≥ 6 时自动显现行内快速搜索框，零请求即时过滤。大屏右下角额外展示**使用习惯**卡片（连续活跃天数、黄金时段、24h 活跃分布、主力模型与子代理协作占比）。
- **交互式堆叠趋势图**：支持 **Token | 费用** 与 **分时 | 累计** 切换、四桶图例显隐/双击隔离、多日点柱下钻当日 24 小时明细，并自动按峰/谷双色区分峰时费用。
- **预算、排费折扣、提醒与导出**：支持 CNY / USD 全局与按供应商日月预算及可选超支拦截（历史上限高于全局时自动展开冲突并支持一键截断；全局预算条超 3 家折叠 `+N`，输入栏药丸跟随当前选中供应商）；供应商可一键排除计费或配置自定义倍率折扣（`0.3×`/`0.5×`/`0.8×`/`1×` 预设及 `0.001–100`）；内置峰谷切换、预算阈值与缓存命中率坍塌主动提醒（支持发送测试提醒、查看与一键解除今日静音及跨标签页去重同步）；筛选栏「导出 ▾」支持生成账单分享图与 6 种 UTF-8 BOM CSV 报表（与供应商筛选实时联动）。

<p align="center">
  <img src="docs/images/token-usage_zh.png" alt="Token 用量大屏，含全局预算进度条、四色堆叠趋势图、CSV 导出菜单、五大统计看板及右下角使用习惯卡片" width="100%" />
</p>

<p align="center">
  <img src="docs/images/settings-usage_zh.png" alt="设置内的 Token 用量页，含全局预算条、四色堆叠趋势图、CSV 导出菜单与五维度统计页签" width="100%" />
</p>

<details>
<summary>展开详情：按供应商排费、自定义倍率折扣、项目聚合与运行开销口径</summary>

- **按供应商排费与倍率折扣**：被排除的供应商在总览、趋势、预算、请求池、CSV 导出与 Agent 工具中统一归零应付费用并保留灰色目录参考价；独立配置的 `providerCostMultipliers`（排费优先于倍率）可在全链路按自定义倍率实时折算并在供应商行展示倍率微标与悬停目录原价。原始 JSONL 账本均不改写，随时可逆；无路由键的历史记录归入底部「缺失供应商」余量行。
- **项目聚合**：聚合全部匹配的顶层会话；目录尾段相同的工作区合并统计。
- **运行开销**：实时记录主对话、上下文压缩、系统辅助调用（审查/标题/摘要等）与联网工具调用；可归属会话的辅助调用同时计入该会话。

</details>

---

### 2. 会话用量页签 & 实时请求池

对话面板提供与「聊天 / 轨迹」并列的**「用量」**页签：

- **右栏停靠（边聊边看）**：支持按会话缩到右侧栏（兼容原生右栏与 `dsh-better-sidebar`），边对话边看实时 token、费用与请求池，随时一键弹回全宽并保留当前筛选。
- **总览带、趋势与实时估算**：顶部展示 6 项核心指标与可交互的「Token 构成」四桶过滤卡；趋势图支持**时间 | 请求序**横轴、模型构成彩条与**含旁路**开关；请求生成中按 3 秒滑动窗口实时估算吐字数与速度（`~` 前缀），结束后无缝切回精确用量。
- **主/子会话与侧边对话钻取 & 请求池**：一键切换「本会话 / 含子会话 / 含侧边」并逐级钻取（支持子代理语义名、团队模式标注及已归档侧边对话返回链路）；实时请求池跟踪等待、生成中、失败与取消状态，标注峰时微标与低缓存命中诊断，并支持按**全部 / 仅失败 / 低缓存**按需状态速筛。

<p align="center">
  <img src="docs/images/usage-tab_zh.png" alt="会话用量页签，含超薄单行总览带、交互式四桶过滤卡、全宽趋势图、实时请求池及 5 桶上下文构成与双栏明细卡片" width="100%" />
</p>

---

### 3. 上下文体检（Beta）

在插件配置卡开启**「上下文体检（Beta）」**后解锁单会话与全局体检视图（默认关闭，保存即时生效）：

- **5 桶上下文构成与明细**：将上下文细分为系统提示、工具定义、对话与附带、思考过程、工具返回，可展开双栏「占用构成」与二级清单浮层；点击「自动压缩线」可查看触发公式 `T = ⌊min(W·R, W−O−H)⌋` 与当前参数代入。
- **全局异常复盘、重读排行与主动压缩**：大屏顶部新增「上下文体检」页签，聚合健康分布、累计额外损耗（旧输出重读、缓存失效差价、重试）、异常会话复盘、**工具与 MCP 重读量排行**（全局与单会话归因，点击查看详情且滚动时自动关闭）及可选的主动压缩协同记录。
- **请求图片压缩与节省可视化（可选）**：开启 `imageCompression` 后，仅在发往模型的请求链路按预设（`compact` / `balanced` / `quality`）或自定义阈值缩放重编码图片，不改变界面历史原图预览；界面同步展示首次压缩/缓存复用、用户与工具来源占比及单会话压图锚点；压缩明细每条提供「对比」入口，可并排或拖动分割线对照压缩前后的清晰度，也可将弹窗放大到铺满整个视口后对比。各档位对模型视觉识别的影响与选型建议见[图片压缩策略实测报告](./docs/testing/2027-01-01-image-compression-vision-impact.md)。

<p align="center">
  <img src="docs/images/global-context-health_zh.png" alt="全局上下文体检视图，含健康分布、累计额外损耗以及异常会话复盘与主动压缩协同记录双栏看板" width="100%" />
</p>

<details>
<summary>展开详情：诊断维度、隐私边界与历史扫描</summary>

- **三维诊断**：前缀缓存稳定性（剔除首轮、压缩/切模型首轮与 5 分钟自然过期）、超龄工具残留（压缩后超出 3 轮宽限期，按缓存读基准价估算）与容量/压缩回本审计。
- **隐私优先**：绝不保存或展示工具输出正文与系统提示词，仅保留脱敏摘要与元数据。
- **历史扫描**：可在插件设置卡一键补齐历史会话健康指标。

</details>

---

### 4. 模型性能视图

模型列表支持切换查看**输出速度（tok/s）**、**首 token 延迟（TTFT）**与**请求耗时**。性能视图的「性能」开关左侧提供速度口径切换，默认**总速度**（流式样本总输出 token ÷ 总耗时，含首字等待与生成时间，更接近实际体感），也可切到**解码速度**（仅按首字后生成时长计算）；排序、进度条与主数字随所选口径切换，旁边的 `?` 悬停说明两者区别。仅统计有效流式样本，不足 5 个样本的模型标记为样本不足、不参与排名。同一模型的请求来自多个供应商时，综合行下方会按供应商缩进展开各自的当前口径速度、首字与耗时；单供应商模型保持一行紧凑显示。

---

### 5. DeepSeek 峰谷定价与模型计费

每条记录按自身时间戳实时计费，全面适配 **DeepSeek V4 工作日峰谷与节假日全天闲时**规则：

- **北京时间 & 节假日口径**：全程按 UTC+8 判定工作日峰时（09:00–12:00、14:00–18:00），联动 [model-price-table](https://github.com/LaoYueHanNi/model-price-table) 节假日日历，法定节假日与周末（含调休补班日）全天按谷价计费。
- **全链路峰谷感知与发消息前缓存丢失预警**：费用卡悬停拆解峰/谷费用与「错峰可省」；趋势图叠加峰时背景带与双色费用柱；输入栏药丸实时显示峰/谷微标、下一次切换倒计时、日/月预算水位，并在切模型/渠道、上下文压缩或静默超过该模型族经验超时阈值时给出单向「无缓存」预警（绝不承诺仍在缓存）。
- **实时定价表、别名关联 & 缓存丢失观测**：筛选栏「定价表」支持搜索全量云端模型、查看当前峰/谷生效价、模拟计费与本地别名映射；紧邻左侧的「缓存观测」弹窗按供应商分组展示近 45 天各模型族的预警阈值、命中/超时丢失次数与实测停顿间隔。

<p align="center">
  <img src="docs/images/peak-pricing_zh.png" alt="DeepSeek V4 峰谷计费视角：费用卡悬停拆解峰时占比 64% 与错峰可省 ¥2.07，下方趋势图叠加北京时间峰时阴影带与峰/谷双色柱" width="100%" />
</p>

<p align="center">
  <img src="docs/images/composer-pill_zh.png" alt="对话输入栏实时峰谷费用药丸与用量明细浮窗，展示当前 ×2 峰时倍率、转谷倒计时、峰时占比、错峰可省金额及今日/本月全局预算水位" width="348" />
</p>

<p align="center">
  <img src="docs/images/pricing-table_zh.png" alt="实时定价表弹窗，支持模型搜索、DeepSeek V4 当前峰/谷生效价与 ×2 峰时规则展示、模拟计费及别名关联" width="100%" />
</p>

<details>
<summary>展开详情：模型匹配顺序与云端同步</summary>

- **匹配顺序**：原名 ID → 去 provider 前缀 ID → 上游 `aliasPatterns` 正则（未命中不猜价）。
- **云端同步**：每次启动自动拉取上游价格镜像，校验失败自动保留上次有效镜像；详见 [docs/pricing.md](./docs/pricing.md)。

</details>

---

### 6. 账单分享图

「导出 ▾」菜单顶部提供**「生成账单分享图」**，自动继承当前日期、项目、模型与供应商筛选，采用单模板左图右控布局与统计页同口径出图：

- 卡片以**总 Token** 为视觉主角，配以 2×2 核心指标（总费用、**AI 总时长**、调用次数、缓存命中率）、每日 Token 柱图、**Top 5 模型**与主力项目。
- 右侧操作栏支持**今天 / 近 7 天 / 近 30 天 / 自定义**（最长 366 天，复用插件日历选择器）、**隐藏真实金额 / 匿名项目名**隐私开关、**临时计入不计费供应商**开关，以及单行一键复制或下载 2× PNG（1120 × 1880）。

<p align="center">
  <img src="docs/images/bill-share_zh.png" alt="账单分享图弹窗：左侧为以总 Token 为主角的 30 天账单实时预览（含 AI 总时长、Top 5 模型与主力项目），右侧为时间范围、隐私脱敏、临时计入不计费供应商开关与单行复制/下载 PNG 操作栏" width="100%" />
</p>

---

<!-- 限时展示：2026 年度报告入口仅在 2026-12-01 至 2027-01-10 出现。
     2027-01-11 起请删除本节描述及图片引用，但保留 docs/images/annual-report*.png 与 screenshots.json 中的年度报告条目。 -->

## 限时彩蛋：年度报告

每年 12 月 1 日至次年 1 月 10 日，用量分析大屏顶栏会出现「年度报告」入口：将全年 Token、活跃热力图、使用习惯、费用与节省、协作与峰值浓缩为 4 张可循环拖拽的扇形卡片，支持 2×2 四宫格 / 1×4 竖版 / 单张 2× PNG 复制下载，以及匿名项目与隐藏金额脱敏开关。

<p align="center">
  <img src="docs/images/annual-report_zh.png" alt="2026 年度报告扇形卡片弹窗，展示全年总用量、请求数、全年支出、活跃天数、全年活跃热力图与 2× PNG 分享工具栏" width="100%" />
</p>

---

## 供应商配额与订阅额度总览

- **全局「订阅额度」页签**：用量分析大屏新增「订阅额度」总览页签（已解耦统计主查询 `stats`，可独立秒开），集中展示全部已配置套餐与账户余额，每张卡片可直接切换**「计入费用」**。
- **输入栏快捷配额**：输入栏配额按钮自动跟随当前选中供应商，点开查看余量与 14 类细分故障排查提示。

<p align="center">
  <img src="docs/images/global-quotas_zh.png" alt="全局订阅额度总览页签，集中展示智谱 GLM、OpenCode Go、DeepSeek 账户与 MiniMax Coding Plan 额度及计入费用快捷开关" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/zhipu-plan-usage_zh.png" alt="智谱 GLM 配额面板" />
      <br />
      <sub>智谱 GLM Coding Plan</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/opencode-go-plan-usage_zh.png" alt="OpenCode Go 配额面板" />
      <br />
      <sub>OpenCode Go 套餐</sub>
    </td>
  </tr>
</table>

| 供应商 | 展示指标 |
| --- | --- |
| **智谱 GLM Coding Plan**（国内 / 国际） | 5 小时、每周（部分套餐另有每月） |
| **智谱 GLM 按量余额** | 账户余额 |
| **Kimi For Coding** | 5 小时、每月 |
| **Moonshot Kimi 按量余额** | 账户余额 |
| **MiniMax Coding Plan**（国内 / 国际） | 5 小时、每周 |
| **小米 MiMo**（按量 / Token Plan） | 账户余额或套餐窗口（5 小时 / 每周 / 每月 / 每日） |
| **阶跃星辰 StepFun** | ¥ 账户余额 |
| **OpenCode Go / Command Code / OpenKodo / Cline Pass** | 5 小时、每周、每月 |
| **Ollama Cloud** | 每月内含额度、已购额度 |
| **DeepSeek**（API Key / 账号） | ¥ 账户余额 / 充值与赠金余额 |
| **硅基流动 SiliconFlow**（国内 / 国际） | 账户余额（¥ / $） |
| **OpenRouter** | $ 剩余额度 |
| **Sub2API**（中转站，按路由键 `sub2api` 显式匹配） | 套餐窗口 / 剩余额度 |
| **New API / One API / VoAPI**（中转站，按路由键显式匹配） | 令牌可用额度（含无限额度已用统计） |
| **Magpie 网关** | 自动识别并只读聚合上游账号配额卡 |
| **火山方舟 Coding Plan / Agent Plan**（自定义配额模板） | 5 小时、每周、每月窗口（Host 侧独立 IAM AK/SK） |
| **阿里云百炼 / 千问 Token Plan（个人版）**（自定义配额模板，国内 / 国际） | 月度 Credits 用量、总额与重置时间（Host 侧独立 RAM AK/SK） |

> 配额查询由独立子组件 `token-usage-quota` 提供（默认开启），不需要时可在插件详情页直接关闭，关闭后不再读取任何密钥或发起余额请求。安全边界：中转站适配器（Sub2API、New API / One API / VoAPI）严格按路由键显式匹配，Magpie 网关探测仅限本机回环地址或显式命名路由，**绝不向未知公网域名盲测或外发密钥**；自定义配额模板（火山方舟、阿里云百炼 / 千问 Token Plan）的密钥仅保存在 Host 侧 DSH `credentials` 服务中，前端永不回显明文。暂不支持：阿里云按量资金账户余额、ZenMux、智谱团队版、Claude / Codex / Gemini / Grok 官方订阅、GitHub Copilot。

<details>
<summary>Magpie 网关接入与缓存说明</summary>

- **零配置接入**：任意指向 Magpie 网关（默认 `http://127.0.0.1:3425/v1`）的 OpenAI 兼容供应商会自动通过 `hello` 识别；本机网关无需密钥。
- **只读缓存（`?kept=1`）**：仅读取 Magpie 本地缓存，不触发上游刷新；多账号备份池以均值水位显示圆环并在面板内逐账号列出余量。

</details>

---

## dsh-go 原生界面

在装有 `dsh-go-bridge` 的主机上通过 `dsh-go` 客户端连接时，同一份 `@laoyuehanni/dsh-token-usage` 插件包会自动启用原生界面（标准 DSH Web / CLI 宿主无桥接时零开销、零影响）：

- **输入框紧凑胶囊（`open-usage`）**：输入框上方仅保留一个极简的「用量」小胶囊（不占通栏长条，也不触发多余的系统「插件」按钮），对话内点击秒开纯粹的「本对话用量」详情弹层，新对话页点击打开全局用量与额度。
- **会话概览卡（`session-overview`）**：挂载于「会话详情 → 概览」的紧凑卡片（本对话费用、总 Token、缓存命中、主力模型、调用次数与速率），一键进入详情。
- **场景分态面板（`usage-panel`）**：
  - **会话内打开**（从停靠卡、概览卡或对话插件入口）：仅呈现纯粹的「本对话用量」详情（本对话 KPI + 走势线、可选上下文健康、模型费用卡、默认收起的 Token 构成明细与速率、一键复制摘要），不混入全局周期切换与供应商额度；
  - **左下角「全部功能」打开**（全局视角）：呈现原生双页签 `tabs`——「用量统计」（`今日 / 7 天 / 30 天` 横向 `segmented` + 随周期联动的迷你趋势线 + Top 6 模型 + 明细折叠）与「供应商额度」（64dp 环形进度圈 + 余额/重置明细 + `emptyState` 空态降级 + 延后异步强制刷新）。

> 数据口径说明：Token 用量统计仅覆盖 DSH 来源会话；供应商额度按已配置供应商账号维度实时查询，反映账号级真实余量。

---

## 配置

所有选项均可在宿主**插件页**配置卡中直接修改（即时生效，无需重启），也可写入 `cordis.yml`：

```yml
plugins:
  token-usage:
    path: D:/data/token-usage      # 默认：~/.dsh/token-usage/（修改后自动迁移历史数据）
    pricingRegion: overseas        # domestic（国内 Gitee，¥）| overseas（全球 GitHub，$）
    sidebarPinned: false           # true 固定在左侧栏；false 收于「更多」菜单
    settingsSectionEnabled: true   # 是否在「设置 → Token 用量」展示统计页
    contextHealthEnabled: false    # Beta：上下文体检（默认关闭）
    agentToolEnabled: false        # 是否注册只读工具 token_usage_stats（默认关闭）
    requestPoolLimit: 20           # 实时请求表条数上限（1–1000，默认 20）
    excludedCostProviders: []      # 排除计费的供应商路由键列表（排费优先于倍率）
    providerCostMultipliers:       # 供应商自定义计费倍率（0.001–100，默认 1）
      magpie: 0.5
    budget:
      daily: { cny: 20, usd: 3 }   # 每日预算上限（0 或省略为不限）
      monthly: { cny: 300, usd: 45 } # 每月预算上限
      warnRatio: 0.8               # 预警阈值（0.5–0.99，默认 0.8）
      hardBlock: false             # true 时超支暂停新主对话与子代理请求
      providers:                   # 可选：按供应商单独覆盖预算上限与拦截策略
        deepseek:
          daily: { cny: 10, usd: 0 }
          monthly: { cny: 150, usd: 0 }
          warnRatio: 0.8
          hardBlock: false
    alerts:                        # 主动消息提醒（去重与今日静音仅存于浏览器 localStorage）
      enabled: true                # 总开关（默认 true）
      inAppToast: true             # 应用内轻提醒（默认 true）
      osNotification: false        # 浏览器系统通知（默认 false）
      peak:
        enabled: true              # 峰谷切换提醒（默认 true）
        leadMinutes: 10            # 进峰提前量：5 | 10 | 15 分钟（默认 10）
        notifyOffPeak: true        # 转入闲时时提醒（默认 true）
      budget:
        enabled: true              # 预算预警/超支提醒（默认 true）
      contextAnomaly:
        enabled: true              # 前缀缓存命中率坍塌提醒（默认 true）
  token-usage-quota:
    enabled: true                  # 关闭后不再读密钥或联网查余额
    intervalSec: 60                # 轮询间隔（秒，15–3600）
  token-usage-context-health:
    contextHealthEnabled: false    # Beta：上下文体检（默认关闭）
    activeCompaction:
      enabled: false               # Beta：主动压缩协同（默认关闭）
      toolEnabled: false           # 是否向模型注册主动压缩工具
      advisoryEnabled: false       # 是否启用后台压缩建议
    imageCompression:              # 可选：仅在发往模型请求时压缩图片，不改原图预览
      enabled: false               # 默认关闭
      preset: balanced             # compact | balanced | quality
      maxLongEdge: 1280            # 可选整数 >= 64
      targetBytes: 256000          # 可选整数 >= 1024，且 <= maxBytes
      maxBytes: 409600             # 可选整数 >= 1024
```

---

## 开发

```sh
pnpm install
pnpm build:all
pnpm test                # vitest
dsh plugin --profile web add link:D:/plugins/dsh-token-usage
```

重新构建并重启 `dsh web` 即生效，客户端开发可在插件目录运行 `pnpm watch:client` 热重载。`lib/` 不进仓库，`pnpm publish` 时现场构建打入 tarball。

<details>
<summary>临时挂载（仅当次启动生效，不改 profile）</summary>

复制 `cordis.example.yml` 为 `cordis.yml`，将 `name` 改为本机 `lib/index.js` 的绝对 `file://` URL，然后启动：

```sh
dsh web --patch <插件目录>/cordis.yml
```

</details>

---

[dsh]: https://github.com/deepseek-ai/deepseek-harness
