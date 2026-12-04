<div align="center">

<img src="./icon.svg" width="64" height="64" alt="dsh-token-usage 图标" />

# dsh-token-usage

**面向 [DeepSeek Harness (dsh)][dsh] 的一站式 Token 用量统计、DeepSeek 峰谷与节假日精准计费、模型测速、上下文健康与供应商配额监控插件。**

<p>
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="awesome · DSH plugin" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/v/%40laoyuehanni%2Fdsh-token-usage?color=cb3837" alt="npm version" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/dm/%40laoyuehanni%2Fdsh-token-usage?color=0ea5e9" alt="npm downloads" height="20" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.3-6366f1" alt="dsh >= 0.2.1-rc.3" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/dsh-token-usage" alt="MIT License" height="20" /></a>
</p>

**简体中文** · [English](./README.md)

[快速安装](#安装) · [核心功能](#核心功能) · [供应商配额](#供应商配额) · [峰谷定价](#5-deepseek-峰谷定价与模型计费) · [配置](#配置) · [本地开发](#开发)

</div>

<p align="center">
  <img src="docs/images/token-usage_zh.png" alt="Token 用量大屏，含四色堆叠趋势图与五大统计看板" width="100%" />
</p>

---

## 核心亮点

| 能力 | 一句话说明 |
| --- | --- |
| **DeepSeek 峰谷定价 & 节假日闲时** | 统一按**北京时间（UTC+8）**与法定节假日日历精准核算 DeepSeek V4 系工作日峰谷与周末/节假日全天闲时；涵盖费用卡峰谷拆解与错峰省钱测算、趋势图峰时背景带与双色费用堆叠、请求池峰标及输入栏药丸实时峰/谷倒计时。 |
| **全宽大屏 & 设置统计页** | 侧栏大屏与 **设置 → Token 用量** 同步展示五大维度及升级趋势图（分时四色堆叠柱 / 累计平滑堆叠面积、`Token \| 费用` 切换、多日点柱下钻 24 小时）。 |
| **会话用量 & 实时请求池** | 对话面板新增 **用量** 页签，提供全宽趋势与底部模型构成带、「时间 \| 请求序」横轴与「含旁路」开关、主/子会话钻取、实时请求池与流式速度估算。 |
| **上下文体检（Beta）** | 单会话运行时体检（缓存稳定性、旧工具残留计费、压缩回本测算）与全局汇总视图：健康分布、异常会话分页复盘、按币种分开的额外损耗。 |
| **模型性能测速** | 基于流式样本统计各模型的平均输出速度（tok/s）、首 token 延迟（TTFT）与请求耗时。 |
| **云端定价 & 本地别名关联** | 启动自动同步 [model-price-table](https://github.com/LaoYueHanNi/model-price-table) 价格表，支持 ¥ / $ 切换、定价表实时峰/谷态与模拟计费、未定价模型本地关联。 |
| **多厂商配额监控** | 输入栏一键查看智谱 GLM、Kimi、MiniMax、OpenCode Go、Command Code、DeepSeek、OpenRouter 及 Magpie 网关余量。 |

---

## 安装

需要 **dsh `0.2.1-rc.3`** 及以上版本。

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

> [!TIP]
> 包已声明 `dsh.bundle`，执行 `add` 会自动挂入 profile，开箱即用；首次启动会幂等补齐安装前的历史记录（无法解析的会话日志会跳过并计数，不中断同步）。

**更新与移除**

```sh
# 更新插件
dsh plugin --profile web update @laoyuehanni/dsh-token-usage

# 移除插件（$DSH_HOME/token-usage/ 下的历史数据会保留，需要时手动删除）
dsh plugin --profile web remove @laoyuehanni/dsh-token-usage
```

<details>
<summary>从旧版 <code>github:</code> 直装（≤ 0.3.7，包名 <code>dsh-token-usage</code>）升级？</summary>

GitHub 直装已终止（仓库不再携带构建产物）。原地 `update` 会导致加载失败，请先移除旧包名再从 npm 重新安装：

```sh
dsh plugin --profile web remove dsh-token-usage
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

`$DSH_HOME/token-usage/` 下的历史数据会完整保留。

</details>

---

## 核心功能

### 1. 主列全宽大屏 & 设置统计页

- **双入口同步**：侧栏「用量分析」（默认收于「更多」菜单，可常驻）打开全宽大屏（窄屏自动切单列）；**设置 → Token 用量**以五页签呈现同一套纯账单视图（**按项目 / 按模型 / 按会话 / 按供应商 / 运行开销**）。
- **多维筛选与直达**：共用日期区间、项目筛选、模型筛选及 `1d`/`7d`/`30d` 快捷按钮，配备八张紧凑汇总卡片（请求卡带「失败」与「开销」徽章；存在峰时费用时，费用卡右上角呈现「峰 XX%」胶囊，悬停即可展开峰/谷费用拆解与**「错峰至谷时可省」**测算）。支持按总 token / 费用 / 最近活跃排序，**Ctrl+点击**会话行可直接跳转对应对话。
- **交互式堆叠趋势图**：全宽大屏与设置统计页统一配备 **Token | 费用** 与 **分时 | 累计** 切换——分时模式绘制四色圆角分段堆叠柱（缓存读 / 输入 / 缓存写 / 输出）、有效非零均值虚线与费用柱（含峰时账单时自动拆为**峰时琥珀金 + 谷时柔和绿**双色堆叠）；累计模式渲染四色平滑堆叠面积，带悬停左亮右暗分区与末端微光锚点。支持交互式四桶图例（单击显隐、双击单桶隔离并即时重算 Y 轴）与自适应 HTML 富卡片 Tooltip；多日视图可**点击日期柱子下钻当日 24 小时明细**（单日视图自动叠加北京时间峰时背景带），并一键**「返回原区间」**。
- **侧栏与入口开关**：在宿主**插件页**的配置卡中开启**「常驻侧边栏」**，可将入口从「更多」菜单移至左侧栏固定行（两处互斥）；也可按需关闭**「在设置中显示 Token 用量」**，或开启**「上下文体检（Beta，默认关闭）」**。开启后大屏顶部出现平级的**「Token 用量 | 上下文体检」**视图切换，而**设置 → Token 用量**始终保持纯账单视图。

<p align="center">
  <img src="docs/images/settings-usage_zh.png" alt="设置内的 Token 用量页，含四色堆叠趋势图与五维度统计页签" width="100%" />
</p>

<details>
<summary>展开详情：按供应商维度、项目聚合与运行开销口径</summary>

- **按供应商统计维度**：逐个路由键列出展示名、相对进度条、总 token、缓存命中率与已计费用；设置页与大屏各自记住「总 token / 费用」排序选择。无路由键用量（日志已删、旧版历史、全局运行开销等）单列为沉底弱化的「缺失供应商」余量行，悬停可看原因——属于已知差额而非丢数。
- **项目聚合规则**：项目行在会话列表截断前聚合全部匹配的顶层会话；目录尾段相同的工作区会合并统计。
- **实时记录与运行开销**：实时记录每一次 provider 计费调用，涵盖主对话、上下文压缩及系统辅助调用（自动审查、会话标题生成、时间线报告、推理翻译）。**联网工具**单独记录每次 `web_search` 与 `web_fetch` 的调用次数、查询条数、耗时与失败状态（宿主报告 token 时计入总量与费用，否则仅展示次数）。可归属会话的辅助调用同时计入该会话总量、趋势与请求池；其余保持全局口径归入**运行开销**看板（辅助调用历史无法回补，升级后即开始记录）。

</details>

---

### 2. 会话用量页签 & 实时请求池

对话面板新增与「聊天 / 轨迹」并列的**「用量」**视图页签：

- **超薄总览带与输入栏实时峰谷药丸**：顶部以单行超薄总览带并排呈现六张紧凑指标卡（成功请求数带按失败类别展开的胶囊、费用卡带「峰 XX%」悬停拆解与错峰省钱测算、总 token、缓存命中率、平均首 token、token 速度）与右侧独立的**「Token 构成」**四桶交互过滤卡（支持单击显隐、双击隔离，窄屏自动折落为扁条）；范围开关与健康胶囊分居顶栏左右两端，切换「本会话 / 含子会话」不跳动。对话输入栏的费用药丸在当前模型启用峰谷定价时实时显示**「峰 / 谷」**微标与下一次切换倒计时（如 `12:00 转谷 · 剩 30m`，跨周法定长假自动以 `MM-DD HH:mm` 显示节后首峰），展开面板即可查看当前倍率与本会话峰时占比。
- **全宽趋势、模型构成与旁路分层**：趋势图独占全宽并在底部分割线下方内嵌按模型构成带——单模型会话收敛为紧凑 1 行（保留未定价提示与价格关联入口），多模型会话自动展开占比彩条，点击模型行可高亮趋势图中对应柱子。时间轴模式下（跨度 ≤ 7 天）自动在峰时模型上叠加**北京时间峰时背景带**（周末与法定节假日自动免峰不绘制）；横轴支持**「时间 | 请求序」**切换，其中请求序在分时模式下按容器宽度自适应折叠（窄屏等步长合并、宽屏 1:1 展开）；默认展示纯净主对话上下文波动，将标题生成、自动审查等系统旁路调用折叠为基线青色菱形微标并在悬停浮窗展示明细，同时在趋势图头部提供**「含旁路」**一键开关，展开查看并以低透明度视觉降权呈现。
- **生成中实时估算**：请求生成期间，顶部「最新请求」卡片与「实时请求」表中所有生成中行，会基于流式增量按 3 秒滑动窗口实时估算已输出 token 与瞬时吐字速度，统一以 `~` 前缀和强调色展示；分词密度按 `(provider, model)` 在线 EMA 校准，存在生成中请求时串行轮询提频至 500ms，请求结束后无缝切回服务商官方精确用量。
- **子会话与团队协作钻取**：一键切换「本会话 / 含子会话」，支持逐级钻取并返回。适配 DSH 0.2.2+ 子代理**语义名**（如 `researcher`、`agent-1`），根会话启用协作时标注**「团队模式」**，并将无本地会话的**外部子代理**弱化标注为不计入本地账本。
- **实时请求池**：「最新请求」面板 +「实时请求」表（默认最多 19 条历史，可通过 `requestPoolLimit` 配置至多 1000 条），运行中即可见等待、生成中、失败与已取消请求，每次 provider 尝试独立成行，对峰时计费请求标注**「峰」微标**（悬停显示峰时倍率），并对低缓存命中给出行内诊断。
- **上下文体检（Beta）**：会话顶栏的轻状态健康胶囊、压缩请求行可展开的**「真实净省费用 + 工作集缺页审计」**徽章，以及请求池下方的独立**「上下文占用与健康」**卡片（缓存稳定性、超龄工具残留计费、压缩进度与盈亏回本测算）。卡片用去术语化的语言解释每个维度，绝不保存或展示工具输出正文；未定价模型自动降级为仅结构诊断。

<p align="center">
  <img src="docs/images/usage-tab_zh.png" alt="会话用量页签，含超薄单行总览带、交互式四桶过滤卡、全宽趋势图、底部模型构成带、实时请求池与上下文健康卡片" width="100%" />
</p>

---

### 3. 上下文体检（Beta）

在插件配置卡开启**「上下文体检（Beta）」**后，单会话与全局两个入口同时解锁。默认关闭以保持账单视图纯净，保存后即时生效。

- **自动压缩线学术公式浮层**：上下文卡片中的**「自动压缩线」**标签是一个可交互触发器——悬停、聚焦或点击固定后，通过 body portal 弹出紧凑学术卡片：展示公式 `T = ⌊min(W·R, W−O−H)⌋`，逐行解释模型上下文上限 `W`、触发比例 `R`、输出预留 `O`、压缩缓冲 `H` 的含义与当前值，并给出等号对齐的实数代入推导；当 `W−O−H` 低于 `⌊0.15W⌋` 时额外提示小窗口保护/实际覆盖值。
- **跨 Preset 压缩策略解析**：自动压缩线按活 Agent 的 Preset 隔离域、同 Preset 同伴、`ctx.loader` 合并声明、Host 全局配置与内置默认值逐级解析，并支持 `modelPolicies` 与 `retainTokens` 覆盖；策略指纹参与缓存失效，确保界面展示的触发线与实际压缩点一致。
- **全局汇总与异常复盘**：全宽大屏新增平级的**「Token 用量 | 上下文体检」**切换。体检视图展示健康分布、按币种分开统计的累计额外损耗（旧输出重读、缓存失效差价、重试）、结构均值，以及可**按项目 / 问题原因筛选**的异常会话复盘列表（每页 10 条）。支持按额外损耗、压缩线、旧输出占比、最近活跃排序；点击模型列可查看每次切模型发生在第几轮。账单视图的「会话」卡同时提供**「仅看异常」**开关与**「额外损耗」**排序。

<p align="center">
  <img src="docs/images/global-context-health_zh.png" alt="全局上下文体检视图" width="100%" />
</p>

<details>
<summary>展开详情：三维诊断轴、扫描与隐私边界</summary>

- **三维正交诊断**：前缀缓存稳定性（自动剔除首轮、压缩/裁剪后首轮、切模型首轮及间隔超 5 分钟的自然过期）、旧工具残留（仅统计最后一次成功压缩后仍存活、且超出 3 轮用户对话宽限期的工具结果，按缓存读基准价计算，与缓存失效差价正交去重）、容量压力与压缩回本/工作集缺页审计。
- **只读与隐私优先**：插件从不持久化或展示工具输出正文，只保留脱敏截断的目标摘要、token 数与 call/seq 引用。点击**「查看轨迹 ↗」**会先 `loadThrough` 再打开宿主官方轨迹抽屉。
- **历史扫描**：插件卡中的**「开始扫描」**可补齐历史会话健康指标；无法读取的遗留日志会中性说明，Beta 关闭期间新建的会话通过 `contextHealthSyncedAt` 时间戳区分，不会反复催扫。

</details>

---

### 4. 模型性能视图

模型列表支持一键切换至**平均输出速度**、**首 token 延迟**与**请求耗时**视图：

- 无计时请求不参与性能评价；
- 速度与首 token 均值仅取流式样本，少于 5 个流式样本的模型标记为样本不足、不参与排名；
- 汇总格式变化时自动从历史记录回填计时数据，无需手动清缓存。

---

### 5. DeepSeek 峰谷定价与模型计费

每条记录按自身时间戳精确计费（¥ 或 $ / 百万 token），全面适配 **DeepSeek V4 系工作日峰谷与非工作日全天闲时**规则，未定价模型高亮告警并暂按 0 计：

- **北京时间统一口径（UTC+8）**：峰谷时段与星期判定全程固定按北京时间执行，海外或跨时区机器也与 DeepSeek 官方计费窗口（工作日 09:00–12:00、14:00–18:00 峰时）完全一致。
- **法定节假日与周末全天闲时**：联动上游 [model-price-table](https://github.com/LaoYueHanNi/model-price-table) 节假日日历（已内置国务院 2026–2027 法定放假安排），法定节假日（含落在周一至周五的假期）与周六/日（含调休补班日）均全天按谷价计费；日历或规则更新后下次读取自动重算历史汇总。
- **全链路峰谷感知与错峰测算**：
  - **费用卡**：出现峰时支出时展示「峰 XX%」胶囊，悬停浮窗拆解峰时/谷时费用与请求数，并自动核算**「错峰至谷时可省」**金额；
  - **趋势图 & 请求池**：费用柱自动拆分为峰时/谷时双色堆叠，单日 24h 与 ≤7 天会话时间轴叠加北京时间峰时背景带（自动跳过周末与法定节假日），实时请求池对峰时调用标注「峰」微标；
  - **输入栏药丸实时倒计时**：启用峰谷模型时实时展示「峰 / 谷」徽章与下一次切换时刻（前瞻 15 天，覆盖 9 天春节长假并在跨周时自动显示 `MM-DD HH:mm`）。
- **实时定价表与别名关联**：点击看板中有定价的模型名可查看完整规则表（标注星期限制、**「节假日除外」**与 `×2` 峰时倍率）；过滤条行尾提供**「定价表」**弹窗，支持搜索全部云端模型、实时显示当前峰/谷生效价与模拟计费，并通过**「模型别名关联」**管理或撤销本地别名映射。

<p align="center">
  <img src="docs/images/peak-pricing_zh.png" alt="DeepSeek V4 峰谷计费视角：费用卡悬停拆解峰时占比 47% 与错峰可省 ¥2.42，下方趋势图叠加北京时间峰时阴影带与峰/谷双色柱" width="100%" />
</p>

<p align="center">
  <img src="docs/images/composer-pill_zh.png" alt="对话输入栏实时峰谷费用药丸与用量明细浮窗，展示当前 ×2 峰时倍率、12:00 转谷倒计时、峰时占比与错峰可省金额" width="348" />
</p>

<p align="center">
  <img src="docs/images/pricing-table_zh.png" alt="实时定价表弹窗，支持模型搜索、DeepSeek V4 当前峰/谷生效价与 ×2 峰时规则展示、模拟计费及别名关联" width="100%" />
</p>

<details>
<summary>展开详情：模型匹配规则、云端同步与升级说明</summary>

- **匹配顺序**：原名 ID → 去除 provider 前缀 ID → 上游 `aliasPatterns` 正则（忽略大小写，严格区分版本与变体，不再读取旧 `aliases`；未命中或歧义不猜价）。
- **云端自动同步**：每次启动自动同步上游 [model-price-table](https://github.com/LaoYueHanNi/model-price-table) 镜像，价格修订欢迎去上游提 PR 让全用户受益。手工编辑的 `pricing.json` 升级后不再读取（文件保留在磁盘）。新镜像校验失败保留旧有效镜像；无法可靠重算时保留可用用量并隐藏不可靠费用。
- **未定价模型处理**：支持就地搜索已有模型、预览完整规则、显式保存本地关联并重算历史，以及一键打开预填好的上游 Issue 草稿（不会自动提交）。
- **从 ≤ 0.4.1 升级到 ≥ 0.4.2**：首次打开统计页会触发一次历史汇总全量重建，属一次性预期行为。
- 完整计费规则链、云端 feed 格式与自建镜像配置见 [docs/pricing.md](./docs/pricing.md)。

</details>

---

## 供应商配额

输入栏模型选择器左侧的配额按钮会跟随当前选中的供应商，点开即可查看套餐余量（API Key 供应商复用推理密钥；DeepSeek 账号读取登录态余额）：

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
| **Kimi For Coding** | 5 小时、每月（旧接口响应另含每周） |
| **MiniMax Coding Plan**（国内 / 国际） | 5 小时、每周 |
| **OpenCode Go** | 5 小时、每周、每月 |
| **Command Code** | 5 小时、每周、每月 |
| **DeepSeek**（官方 API Key） | ¥ 账户余额 |
| **DeepSeek 账号** | 充值余额、赠金余额 |
| **OpenRouter** | $ 剩余额度 |
| **Magpie 网关** | 全部上游账号配额卡，按所选模型自动限定到对应供应商 |

> 不支持的供应商自动隐藏按钮；查询失败可在面板内重试。该能力由独立子组件 `token-usage-quota`（**额度与余额查询**）提供，默认开启；主组件不读取任何 API 密钥（仅启动时联网同步公开定价表）。不需要配额查询时，可在 DSH 插件详情页的「包含的组件」列表中直接关闭 `token-usage-quota`（关闭后不再读取密钥或发起余额请求），或在 `cordis.yml` 的 `token-usage-quota` 条目下设置 `enabled: false`。暂不支持：火山方舟、ZenMux、智谱团队版、Claude / Codex / Gemini / Grok 官方订阅、GitHub Copilot。

<details>
<summary>Magpie 网关接入与缓存说明</summary>

- **零配置接入**：声明任意 baseURL 指向网关（默认 `http://127.0.0.1:3425/v1`）的 OpenAI 兼容供应商即可，插件会通过 `hello` 接口自动识别。跨机器共享网关时把网关密钥填进供应商 API Key；本机网关无需密钥。
- **只读网关缓存（`?kept=1`）**：切换模型即刻跟随，轮询、打开面板与重试都只读取 Magpie 自身缓存，不触发上游供应商刷新（需要最新读数请在 Magpie 内刷新）。
- **多账号备份池**：输入栏圆环显示该供应商额度池的**均值水位**并按可用性上色（单账号用尽转黄，全池用尽才转红），面板仍逐账号列出各自余量；路由组场景下各供应商独立展示。

</details>

---

## 配置

以下配置均可在宿主**插件页**的配置卡中直接修改（立即生效），也可写入 `cordis.yml`：

```yml
plugins:
  token-usage:
    path: D:/data/token-usage   # 默认：~/.dsh/token-usage/（修改后自动迁移历史数据）
    pricingRegion: overseas     # domestic（Gitee 镜像，¥ 人民币）| overseas（GitHub 镜像，$ 美元）
    contextHealthEnabled: false # Beta：上下文体检（默认关闭；设为 true 启用单会话与全局体检视图）
    requestPoolLimit: 20        # 最新请求 + 实时请求表最多展示条数（1–1000；省略为默认 20）
  token-usage-quota:
    enabled: true               # 也可在插件详情页「包含的组件」中直接开关，关闭后不再读密钥或联网查余额
    intervalSec: 60             # 轮询间隔（秒，15–3600）
```

> 在插件页修改 `path` 会自动迁移已有数据、无需重启；对话进行中时保存会被拒绝，等待对话结束再保存即可。

---

## 开发

```sh
pnpm install
pnpm build:all
pnpm test                # vitest
dsh plugin --profile web add link:D:/plugins/dsh-token-usage
```

重新构建并重启 `dsh web` 即生效，客户端开发可在插件目录运行 `pnpm watch:client` 热重载。刻意不设 `prepare` 脚本——`lib/` 不进仓库，`pnpm publish` 时现场构建打入 tarball。

<details>
<summary>临时挂载（仅当次启动生效，不改 profile）</summary>

复制 `cordis.example.yml` 为 `cordis.yml`，将 `name` 改为本机 `lib/index.js` 的绝对 `file://` URL，然后启动：

```sh
dsh web --patch <插件目录>/cordis.yml
```

此模式数据记录照常；开发 UI 请使用上面的 `link:` 安装方式。

</details>

---

[dsh]: https://github.com/deepseek-ai/deepseek-harness