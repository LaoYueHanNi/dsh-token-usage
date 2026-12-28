# DR: dsh-go 原生界面适配架构与零侵入按需挂载

Status: implemented

## Problem

`dsh-go`（移动端与桌面端原生客户端）不运行 DSH 插件的 Web 客户端代码（`./client`），而是通过 `dsh-go-bridge` 提供的 `ctx.dshGo` 服务与包根 `package.json` 中的 `dshGo` 清单（NA v1 / v1.5 协议、View v2 组件树）渲染原生入口与面板。

在引入原生适配时，必须同时满足四条工程硬约束：

1. **不破坏标准 DSH 组合包结构**：`package.json` 的根导出 `exports["."]` 指向 `token-usage` 主插件入口（由 `cordis.patch.yml` 按包名 `@laoyuehanni/dsh-token-usage` 加载），不可被改写为只服务 `dsh-go` 的单用途入口。
2. **非 `dsh-go` 宿主零开销、零外部依赖**：普通 DSH Web / CLI 宿主没有 `dsh-go-bridge`，不得新增外部运行时依赖，也不得影响既有统计、路由与 Web 界面。
3. **只读数据复用与安全边界不退化**：供应商凭据与外网请求仍由 `token-usage-quota` 独占（参见 [DR: 独立配额子组件](../implemented/2026-12-02-quota-subcomponent.md)）；输出速率直接复用进程内 `RequestObserver`；原生面板绝不硬编码本机 HTTP 回环端口，也不绕过进程内只读契约。
4. **贴合 `dsh-go` 手机/桌面双端轻量审美并做到会话/全局职责分离**：
   - 输入框上方克制不占地（不拉通栏空条、不叠加冗余系统「插件」按钮），一步直达当前会话详情；
   - 在会话详情「概览」页展示紧凑概览卡；
   - 在左下角「全部功能」全局入口承载跨周期（今日 / 7 天 / 30 天）用量与供应商额度；
   - 完整通过 `sdk/plugin-kit/bin/check.mjs . --load` 离线校验。

## Decision

采用**单包内独立模块目录 + 主入口按需懒挂载（方案 C）**，围绕 3 个克制精准的原生插槽构建会话与全局分态体验：

1. **清单与触点范围（`package.json` `dshGo` 字段）**：
   - `composer.actions`：`open-usage` 静态紧凑胶囊（`label: { zh: '用量', en: 'Usage' }`，`icon: 'chart'`，`effect: { type: 'open', page: 'panel:usage-panel' }`）。自适应内容宽度、无后台轮询、点击本地秒开；对话内打开直达纯净「本对话用量」，新对话页打开进入全局双页签。
   - `overview.cards`：`session-overview`（≤ 16 KiB / 40 节点 / 6 层，实际 7 节点 / 3 层），挂载于「会话详情 → 概览」，展示本对话费用、总 Token、缓存命中、主力模型、调用次数与速率，并提供直达详情按钮。
   - `panels`：`usage-panel`（`presentation: "sheet"`，仅挂载于 `["session.tab", "features"]`，刻意不挂载 `"chat.panel"` 以避免宿主在输入框上方额外画出冗余的系统「插件」胶囊），按 `scope.sessionId` 自动分态：
     - **会话态（有 `scope.sessionId`）**：纯净的「本对话用量」详情，**不显示 `今日 / 7 天 / 30 天` 周期切换，也不显示供应商额度**，仅保留本对话 KPI 浅底卡（带本对话趋势线）、可选上下文健康 `callout`、卡片外上方 `caption` 小标题 + `card: 'surface'` 模型费用卡、默认收起的 `collapsible`「Token 构成明细」（含输出速率）与底部「复制摘要」。
     - **全局态（无 `scope.sessionId`，从左下角「全部功能」或新对话页胶囊打开）**：原生双页签 `tabs`——「用量统计」（横向 `segmented` 切换 `今日 | 7 天 | 30 天`，`metric.trend` 分别按今日逐小时 / 7 天逐日 / 30 天逐日动态联动，Top 6 模型费用卡 + 明细折叠 + 复制摘要）与「供应商额度」（最多 6 家 × 6 窗口、64dp `progress(shape: 'ring')` 环形进度、余额与重置 `keyValue`、`emptyState` 空态降级与延后异步强制刷新）。
   - **刻意不做**：`composer.strip`、`composer.docks`、`drawer.shortcuts`、`drawer.sessionBadge`、`chat.header.actions`、`quickPanel.entries`、`token_usage_stats` 原生工具卡与 `turn.note`，保持触点极简克制。
2. **模块拆分与主入口按需挂载（`src/dsh-go/` + `src/index.ts`）**：
   - 全部原生适配逻辑隔离在 `src/dsh-go/{types,i18n,dock-overview,usage-panel,quota-panel,mount}.ts`，零外部运行时依赖。
   - 在 `src/index.ts` 通过 `ctx.inject(['dshGo'], ...)` 按需挂载；对 `bridge.overviewCard` 做能力检测以兼容旧版桥接器；通过只读函数从既有 `requestObserver.snapshot([sessionId])` 提取输出速率与在途输出 Token 估算。
   - 扩展 `QuotaSnapshotProvider.getOverview`（`src/context-health/contract.ts`）支持可选 `forceRefresh` 与 `signal`，由 `src/quota/plugin.ts` 透传给 `quotaService.snapshotAll`。
3. **统一数据模型、动态结构同步与延后异步刷新**：
   - 全局面板数据分为 `{ usage, quota }` 两棵命名空间子树：切周期只 `patch: { usage }`，刷新额度结构未变时只 `patch: { quota }`；结构变更（如上下文健康可见性或 `quotaViewSignature()` 变更）时触发 `ctx.dshGo.refresh('usage-panel', scope)`。
   - `refresh` 动作返回官方延后效果 `{ pending: { label, timeoutMs: 20_000 }, result: async (signal) => ... }`，避免慢接口触发 3 秒同步超时违规，失败时安全降级为 Toast。
4. **兼容官方离线检查器 `check.mjs --load`**：
   - `src/index.ts` 兼容函数与对象形态的 `logger`，在缺少 `sessions`/`sessionPersistence` 的离线检查环境跳过落盘与 Web 路由，仅挂载只读空态的 `dshGo` 表面；真实宿主运行路径不变。
5. **多 Agent 后端数据边界**：
   - Token 用量统计仅覆盖 DSH 来源记录；供应商额度按账号维度实时查询。

## Alternatives considered

- **使用 `composer.strip` 全宽状态条**：真机实测后被淘汰。`dsh-go` 宿主将 `composer.strip` 固定拉满桌面宽屏（仅 24 字，右侧大片留白）且在流式输出期间隐藏（`visible: !running`），观感空洞且无法在生成期间展示信息。
- **使用 `composer.docks` 停靠卡放在输入框上方**：真机实测后被淘汰。`composer.docks` 在 `v: 2` 下会触发宿主双重边框（外层 Dock 标题栏 + 内层「插件内容」框），展开高度达 ~185px，过于厚重遮挡聊天区域。
- **在 `usage-panel` 声明 `placement: "chat.panel"`**：真机实测后移除。该声明会让宿主在输入框上方额外渲染一个写死名称的系统「插件」胶囊，与自定义「用量」胶囊重复叠加。
- **在会话详情 sheet 里混入 `今日 / 7 天 / 30 天` 周期切换与「供应商额度」页签**：经评审后淘汰。会话详情聚焦当前对话本身，全局统计与账号级额度归位到全局视角，职责更清爽。
- **拆分为 `usage-panel` 与 `quota-panel` 两个独立 sheet 互跳**：实机验收后被淘汰。`dsh-go` v2.3.0 在 sheet 内执行 `open: panel:<id>` 会叠层压栈并挂起底层按钮 loading spinner；全局面板改为单面板内原生 `tabs` 后彻底根治。
- **同包内拆成第四个子组件或独立发布第二个 npm 包**：被否决。按包名扫描清单与 `check.mjs --load` 仅加载 `exports["."]` 的约束决定了单包内按需懒挂载（方案 C）最稳妥。

## Consequences

- **所得**：用户安装单一插件包即可在 Web 端与 `dsh-go` 原生客户端同时开箱即用；输入框上方仅留一个两字宽度的极简「用量」胶囊，无空长条、无多余「插件」按钮、无后台轮询；会话态纯净详情与全局态双页签职责分明；非 `dsh-go` 宿主零运行时开销；零外部依赖；通过 `check.mjs . --load` 零错误零清单提示校验。
- **代价**：`composer.actions` 静态胶囊不在输入框上方常驻显示实时金额/速率，需点击 1 下查看；`overview.cards` 属于 NA v1.5 能力，老版 App 自动忽略但保留胶囊与面板；Token 用量仅覆盖 DSH 引擎记录。

## Testing

- 单元测试：`tests/dsh-go-native.spec.ts` 覆盖中英文格式化与速率文案、会话态纯净详情与全局态双页签分态、随周期联动的 `metric.trend`、`overview.cards` 卡片与预算约束、配额 6×6 环形进度上限与老 App 降级、Deferred 异步强制刷新及旧版桥接兼容。
- 协议校验：`sdk/plugin-kit/bin/check.mjs . --load` 验证清单、`composer.actions` 胶囊、`overview.cards` 与 `usage-panel` 全部零错误通过。
