# DR: 用量视图弹出为独立浏览器标签页（副屏监控）

Status: rejected — Desktop 为主要入口，脱离宿主壳维护独立页面及跨环境适配成本高、收益低，现有原生右侧栏停靠已满足边聊边看

## Problem

在长会话、多子代理（Team 模式）或持续观察流式速度与上下文健康度时，多屏用户可能希望主屏全宽专注对话，将当前会话的用量监控（或全局用量大屏）弹出到独立浏览器标签页并拖至副屏常驻。需要评估 `dsh-token-usage` 是否引入「弹出独立浏览器标签页」能力。

## Proposal

基于插件已接入的宿主 `ctx.webServer`（同 `/token-usage/stats` 路由与同源校验），新增独立页面路由（如 `/token-usage/popout`），并在会话用量页及全局大屏顶栏提供 `↗ 弹出独立标签页` 入口：

1. **数据复用**：弹出页直接请求现有只读统计与实时请求池 HTTP 路由，不新增独立数据层。
2. **跨标签页联动**：主页面与同源弹出页通过浏览器原生 `localStorage`（`storage` 事件）或 `BroadcastChannel` 同步当前活跃 `sessionId`、界面语言与浅/深色主题，支持「跟随当前会话」与「锁定单会话」切换。
3. **无宿主壳渲染**：独立标签页不在 DSH Web Shell 中运行，无法访问 `window.__ModuleLoader__` 共享的 `PLATFORM_MODULES`（`react`、`@deepseek-ai/dsh-client-ui-primitives` 等）、Cordis `ctx` 及宿主 `--dsw-*` 主题变量，需通过独立轻量 HTML 或额外打包内联 React 的自包含入口（`lib/popout.js`）完成渲染。

## Alternatives considered

- **维持原生右侧栏停靠（继续沿用）** —— 已由 [会话用量视图在主列页签与右侧栏之间停靠](../implemented/2026-12-09-session-usage-rightbar-docking.md) 落地，直接接入宿主右侧栏槽位，在 Web 与 Desktop 下体验统一、直接复用 `UsageView` 且与宿主壳和其他右栏插件天然共存。
- **Host 输出纯轻量 HTML 重写副屏视图** —— 零构建膨胀，但无法复用现有 React 组件（`UsageView`、`TrendChart`、`RequestPool`、`ContextHealthCard`），需长期维护两套 UI，交互与视觉必然漂移。
- **`tsdown` 增加内联 React 的独立入口 `lib/popout.js`** —— 可复用部分组件，但必须脱离宿主模块表额外打包 React、维护 primitives 与主题变量垫片，并对依赖宿主 `ctx` 的操作（如跳转会话、打开轨迹抽屉）逐一做无壳降级；在 Desktop 为主要入口的前提下，新窗口/外部浏览器拉起行为、端口可达性与生命周期边界处理繁琐，维护成本远高于实际收益。

## Risks

- **Desktop 主入口体验割裂**：Desktop（Electron）环境中 `target="_blank"` 或 `window.open` 的窗口形态、焦点管理与宿主 `webServer` 可达性不同于纯浏览器 `dsh web`，容易引入跨宿主兼容债务。
- **双轨构建与样式漂移**：脱离 DSH Web Shell 后需自行兜底主题变量与基础组件，宿主设计系统演进时弹出页容易掉队。
- **重新引入条件**：仅当 DSH 宿主（含 Desktop）官方提供插件级独立子窗口 / tear-off tab API，使插件无需脱离宿主壳与共享模块表即可弹出时，再重新评估此提案。
