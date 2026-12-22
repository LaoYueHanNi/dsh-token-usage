# DR: 插件内双路线两步确认自更新徽章

Status: implemented

## Problem

仓库已采用单主干线性演进与 `latest` / `alpha` / `next` 多 dist-tag 发布模型（见 [单主干 `main` 承载 `latest` / `alpha` 双通道发布](../implemented/2026-12-09-single-trunk-alpha-release-channel.md) 与 [正式版不复用已被 rc 占用的版本号](../implemented/2026-09-28-release-beyond-rc-occupied-number.md)）。用户日常查看 Token 用量统计时，无法在插件页面内直观感知新版本发布，需要手动切换至 DSH Plugins 页面逐个核对。

同时，简单的“直连 npm 查 `latest` + 一键更新”存在四类真实风险：

1. **通道错配与标签倒挂**：若对 `alpha` 用户只查 `dist-tags.alpha`，一旦该功能线转正并发布 `latest`（且旧 `alpha` dist-tag 滞后或已清理），用户将永远收不到正式版升级提示；反之若向 `latest` 稳定用户推送 `alpha`/`next`，会破坏稳定用户的零意外原则。
2. **前端频繁直连 npm 与离线阻塞**：前端每次切页或刷新都直接请求 npm registry 既带来冗余流量，也会在离线或受限网络环境中触发控制台报错。
3. **误触与 Promise 悬挂**：单次点击即触发包管理器更新容易误触；而 DSH 宿主在插件更新过程中若发生模块重载或进程重启，客户端持有的 `updateBundle` RPC Promise 可能永久挂起。
4. **宿主与安装来源异构**：旧版 DSH 宿主可能未暴露 `remote.pluginManager.updateBundle`，开发者本地路径/链接挂载（`update !== 'registry'`）也不支持通过 registry 自更新。

## Decision

实现一套 Host 侧检查与 Client 侧两步确认解耦的自更新机制：

1. **Host 侧双路线更新检查（`src/update-check.ts`、`src/update-check-route.ts`）**：
   - 路由 `GET /token-usage/update-check` 受 `route-admission` 保护，仅返回最小必要字段（`currentVersion`、`currentChannel`、`candidateVersion`、`targetChannel`、`checkedAt`），不暴露无关元数据。
   - 使用零第三方依赖的严格 SemVer 2.0.0 比较器，根据当前运行中 `package.json` 的版本号自动识别路线：`*-alpha.*` → `alpha`，其余预发布 → `next`，正式版 → `latest`。
   - **候选版本判定与可选通道偏好**：
     - 支持 `.volatile()` 配置项 `updateChannel`（`'auto' | 'latest' | 'alpha'`，默认 `'auto'`），按实时偏好结合缓存的 `dist-tags` 即时重算候选版本（切换通道无需等待 30 分钟缓存过期或重发外网请求）。
     - `auto`（默认）：按当前安装版本自动识别——`latest` 路线仅对比 `dist-tags.latest`，绝不向稳定用户推送 `alpha`/`next`；`alpha` 路线同时读取 `dist-tags.alpha` 与 `dist-tags.latest` 取 SemVer 较高者（相等时优先 `latest`），既跟进新预览版又在转正或标签倒挂时引导升级至正式版；`next` 路线同理。
     - `latest`：无论当前版本，仅对比 `dist-tags.latest`（不降级）。
     - `alpha`：无论当前版本，同时对比 `dist-tags.alpha` 与 `dist-tags.latest` 取较高者，允许稳定版用户主动尝鲜预览版（仍不降级）。
     - 任何路线与偏好均不提供自动降级（`candidate <= current` 一律返回 `null`）。
   - 查询 npm 轻量级 `/-/package/<name>/dist-tags` 端点，内存缓存原始 `dist-tags`（默认 30 分钟）、失败/离线退避节流（默认 5 分钟）、并发请求合并与 8 秒请求超时；异常时静默降级为无更新，绝不影响主界面与统计功能。

2. **Client 侧宿主能力探测与精确版本更新（`src/client/update-client.ts`）**：
   - 通过可选子 fiber `ctx.inject(['remote.pluginManager'])` 获取宿主 `pluginManager` 远程服务（兼容 Cordis 4.2 子服务隔离，且在不含该服务的旧宿主中不阻塞插件加载），利用 `listBundles` 与 `updateBundle` 探测宿主能力及本包安装来源：仅当 `bundle.installed === true`、`bundle.update === 'registry'`、`bundle.readOnlyReason === undefined` 且 `source` 非本地路径时启用插件内自更新；否则优雅退化为只读提示，不渲染不可用按钮。
   - 执行更新时显式调用 `updateBundle('@laoyuehanni/dsh-token-usage', candidateVersion, {})` 传递精确目标版本号及空选项对象（满足 DSH `typert` 客户端代理的 3 参数强校验），避免 `alpha` 用户在仍有更新的 alpha 版本时被意外切回默认 tag。

3. **插件头部两步确认徽章（`src/client/UpdateBadge.tsx`）**：
   - 挂载在 `TokenUsageSection` 头部（覆盖主页面 `UsagePanelPage` 与设置面板 `settings.section`），保持紧凑克制，遵循 `--dsw-*` 主题令牌；解释性文案（版本对照、`alpha`/`next` 转正说明、退化原因）收敛至 `HoverHint`，成功/失败/退化结果常驻。
   - 状态流转：`idle`（`vX available` / `有新版 vX`，跨通道转正注明正式版）→ 第 1 次点击进入 `confirm`（`确认更新至 vX`，支持取消按钮、外部失焦与 `Escape` 取消）→ 第 2 次点击进入 `updating`（带 **3 分钟无响应超时兜底**，超时结算为“更新失败：宿主未响应”并允许重试）→ `success`（提示刷新页面或重启 DSH 生效）/ `error`（常驻展示可读错误原因并允许重试）。
   - 在设置卡片 `TokenUsageCard` 中提供「更新通道」下拉项（默认 `自动（按当前版本）` / `仅正式版 (latest)` / `包含预览版 (alpha)`），解释文案收敛至标题右侧 `?` `HoverHint`；该设置项**必须始终位于设置卡片所有设置项的最后一项**（紧贴保存/放弃按钮栏之前），后续新增任何设置项须插入在其之前（同时由代码注释与单元测试守门）。

## Alternatives considered

- **浏览器前端直接请求 `registry.npmjs.org`** —— 绕过 Host 进程无法在多标签页/反复切页间共享内存缓存与失败节流，也容易受浏览器 CORS、企业代理或 CSP 策略干扰。输。
- **在设置面板提供通道切换但允许降级回旧版** —— 允许降级会引入数据 schema/配置不兼容风险；仅提供向上升级的三档偏好（`auto` / `latest` / `alpha`），回退仍由 Plugins 页或 CLI 承担，并将该低频设置项固定置底以保持高频设置区紧凑。输。
- **单次点击徽章直接调用 `updateBundle`** —— 头部徽章紧邻视图切换与年度报告入口，极易误触触发包管理变更与宿主重载。输。
- **调用 `updateBundle` 时不传精确版本号（依赖默认 tag）** —— `alpha` 路线用户处于 `0.6.0-alpha.1` 且 `0.6.0-alpha.2` 已发布时，依赖默认 tag 会错误切回旧的 `latest` 或发生通道漂移。输。
- **引入第三方 `semver` 依赖** —— 本包运行时零第三方 `dependencies`，手写严格遵循 SemVer 2.0.0 的解析与比较器仅数十行且易于完整单测覆盖。输。

## Consequences

- 换来：用户在插件主页面与设置面板头部即可发现并安全完成两步确认自更新；`latest` 用户零预发布打扰，`alpha` 用户既能跟进新预览版又能在转正或标签倒挂时平滑升级至正式版；离线/旧宿主/本地开发挂载下完全静默或优雅退化，不阻塞主流程。
- 代价：新增一条受 `route-admission` 保护的只读 HTTP 路由 `/token-usage/update-check` 与一组双语词条；Host 进程在首次访问页面时最多发起一次 8 秒超时的外网 dist-tags 查询（受 30 分钟缓存与 5 分钟失败退避保护）。
