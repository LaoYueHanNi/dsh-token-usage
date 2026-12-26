# DR: dsh-go 原生界面适配作为独立 Cordis entry

Status: implemented

## Problem

插件原来的宿主半侧只有 `token-usage`、`token-usage-quota`、`token-usage-context-health` 三条 entry，界面全部在 Web 客户端；dsh-go 手机 App 的原生界面不执行 Web 客户端代码，因此手机上完全看不到配额胶囊和面板。把 `dshGo` 处理直接塞进现有 entry 又有两个副作用：没有 dsh-go 桥的宿主会多一层 `ctx.inject(['dshGo'], ...)` 等待；dsh-go 插件检查器会加载主入口并因主入口强依赖 `ctx.logger` 而失败。

## Decision

新增独立 entry `@laoyuehanni/dsh-token-usage/dsh-go`（`src/quota/dsh-go-entry.ts`），在 `cordis.patch.yml` 里注册，并把包根导出 `.` 指向它的编译产物；原有三条 entry 通过 `package.json` 的 `exports` 子路径继续可用。清单 `dshGo` 声明一条 `composer.strip` 与一个 `panels`，原生视图由 `src/quota/dsh-go.ts` 的 `buildNativeQuotaView` / `buildNativeStripText` 生成。数据不复制凭据链或适配器逻辑：原生 entry 在 `ctx.inject(['dshGo'], ...)` 内只读调用宿主已有的 `GET /token-usage/quotas` 聚合接口，60 秒轮询一次，面板刷新按钮带 `?refresh=1` 绕过配额缓存；密钥仍只由 `token-usage-quota` entry 读取。

## Alternatives considered

- **在 `token-usage-quota` 的 `apply()` 里直接 `ctx.inject(['dshGo'], mountDshGoQuota)`**：复用内存中的 `QuotaService` 实例、少一次 HTTP，但主入口无法被 dsh-go 检查器加载，且所有宿主都会挂上一条等待桥接的注入。为让上游维护者能持续用检查器验证原生界面，选择独立 entry。
- **复刻配额 HTTP 客户端在原生 entry 里直连供应商**：可以脱离 `token-usage-quota` 运行，但会重复凭据解析、适配器与安全边界，违背「不读密钥」的隔离原则，且两边结果容易漂移。
- **只做 Web 适配**：用户仍无法在手机原生界面看到额度，不满足需求。

## Consequences

- 得：手机原生界面出现额度状态条与「供应商额度」面板，展示 GLM Coding Plan 等全部已配置订阅的窗口、百分比、进度条与重置倒计时；网页版界面与逻辑零改动；未装 dsh-go 桥的宿主不加载原生代码。
- 失：原生 entry 与 `token-usage-quota` 之间多一次本机 HTTP 调用（127.0.0.1，失败静默降级为空列表），且依赖宿主给 `/token-usage/quotas` 的 admission 放行；若将来该路由改成必须鉴权，需要同步调整原生 entry 的读取方式。
