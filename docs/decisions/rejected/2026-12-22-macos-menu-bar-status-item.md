# DR: macOS 原生顶部状态栏展示今日费用与快速切换面板

Status: rejected — DSH Desktop 未向外部插件开放 Tray/状态栏扩展点且宿主本身无 macOS 菜单栏图标，外部插件自拉原生 helper 的分发、签名与生命周期成本过高

## Problem

在 macOS 上使用 DSH 桌面端时，用户可能希望无需切回主窗口即可在顶部菜单栏实时看到今日 token 费用（如 `¥1.23` 或 `$0.42`），点击后弹出轻量面板查看更多统计摘要（输入/输出/缓存 token、请求数、Top 模型、预算进度等），并支持快速切换时间范围、币种或统计维度。需要评估 `dsh-token-usage` 是否支持该能力。

## Proposal

在 macOS 顶部菜单栏常驻一个显示今日费用的状态项，点击后弹出带详细统计摘要与快速切换控件的面板：

1. **状态栏文本**：实时展示今日累计费用，保持短文本以避免占用刘海屏菜单栏空间。
2. **弹出面板**：复用现有统计与汇总数据（`stats` / `rollup`），展示今日费用、token 拆分、模型分布、预算进度等轻量信息，并提供时间范围、币种、维度快速切换及跳回 DSH 主页面的入口。
3. **宿主集成边界**：`dsh-token-usage` 作为外部插件运行在 Host Node 子进程与 Web 渲染进程中，与 Electron Main 进程通过封闭的 IPC 通道隔离，无法直接调用 Electron `Tray` 或 macOS 原生 `NSStatusItem` / `NSPopover`。

## Alternatives considered

- **通过 DSH Desktop 宿主扩展点接入（当前不可行）** —— `apps/desktop` 的 `DesktopTray` 仅在 Windows 启用，且打包配置与启动测试均明确声明 macOS 仅保留 Dock、不提供菜单栏图标；同时 `host-process.ts` 的 `DesktopHostChannel` 仅承载固定内置消息，未向外部插件开放注册 Tray、动态标题或 Popover 窗口的 API。在宿主提供官方扩展点前，外部插件单独发版无法实现。
- **插件进程直接 `spawn` 预编译 macOS 原生 helper（Swift/AppKit）** —— 虽能做到“装插件即用”，但需要在 npm 包内分发 macOS `arm64`/`x64` 二进制、解决未公证二进制被 Gatekeeper 拦截的问题，还必须严密处理 Host 重启、崩溃、卸载及多 DSH 实例并发运行时的僵尸图标与去重问题，维护与分发成本远超收益。
- **独立 macOS 伴侣小程序（SwiftUI `MenuBarExtra`）** —— 原生手感最好、与 DSH 宿主解耦，也可直接读取本地持久化数据或请求本地接口；但这属于独立的桌面端应用产物（需单独安装，公开分发需 Apple Developer 签名与公证），不属于 `dsh-token-usage` npm 插件本身的能力边界，若后续有需求应作为独立项目而非插件内置功能推进。

## Risks

- **跨仓库耦合与版本碎片化**：若强行依赖宿主侧改造，插件需要长期维护宿主版本探测与降级分支，增加兼容债务。
- **平台不对称与分发负担**：该方案仅面向 macOS，会为纯 JS/TS 跨平台插件引入原生二进制分发、公证与平台专属排障成本。
- **重新引入条件**：仅当 DSH Desktop 官方面向外部插件提供标准化的状态栏 / Tray 扩展点（含动态文本与弹出面板挂载机制）时，再重新评估在插件侧接入。
