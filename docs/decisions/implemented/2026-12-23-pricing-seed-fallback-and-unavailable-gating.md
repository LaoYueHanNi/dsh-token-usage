# DR: 内置官方定价种子、双镜像回退与定价不可用门禁

Status: implemented

## Problem

生产反馈中出现多位用户在 `model-price-table` 提交 `deepseek-v4.1-flash`、`deepseek-flash` 等早已收录模型的“新增定价” Issue，且正文中的 `Current pricing table version` 均显示 `Unknown`。根因是两层问题叠加：

1. **首次安装易落入 `pricing-unavailable`（`feedVersion = undefined`）**：全新数据目录无内置镜像；启动同步先延迟 `250ms` 且仅有一次 `5s` 超时的单源拉取，失败后静默吞错且无自动回退或重试，后台拉取完成后也未刷新首屏；网络/代理波动或冷启动竞态都会导致本机缺失 `pricing.ccsa.json`。
2. **定价表整体不可用时仍把所有模型标记为「未定价」**：`attachCosts` 在 `costState !== 'ready'` 时仍将全部模型放入 `unpricedModels`，前端 `CostPill`、`UsageView`、`UsageRows` 均未按 `costsAvailable(costState)` 屏蔽 `UnpricedModelTag`，反向把用户从缺少同步按钮的纯文本状态提示引导去 GitHub 提交假阳性 Issue。

## Decision

在不破坏「云端官方价目表唯一来源、本地 `pricing.ccsa.json` 单文件持久化、云端 > 手动关联 > 自定义单价」既有体系的前提下，分三层落地：

1. **定价不可用门禁与就地一键同步**：
   - `src/stats.ts`（`attachCosts`）在 `costState !== 'ready'` 时直接返回 `unpricedModels = []`，不再将已知模型误报为缺定价。
   - 前端 `CostPill.tsx`、`UsageView.tsx`、`UsageRows.tsx` 纵深防御，仅在 `costsAvailable(costState)` 时渲染 `UnpricedModelTag`；`CostPill.tsx` 优先读取 `detail?.feedVersion ?? summary.feedVersion` 消除 chip/detail 瞬时错位。
   - `PricingStatus.tsx` 在 `costState === 'pricing-unavailable'` 时渲染紧凑警告条并内嵌「同步定价表」按钮（保持 `<p role="status">` 纯文本语义不变），点击直接调用 `POST /token-usage/pricing-sync` 并在成功后广播 `pricingTableChanged()` 刷新全部已挂载视图。
2. **随包内置官方定价种子（仅默认源首次缺失时落盘）**：
   - 随包打包一份经 `coerceCloudPricing` 校验的上游标准快照 `assets/pricing.default.json`（列入 `package.json` `files`，并提供 `pnpm run update-pricing` 脚本按需刷新，CI 发版不联网拉取）。
   - 仅当未配置自定义 `pricingUrl*`（`usesDefaultPricingSource` 为真）且目标目录尚无 `pricing.ccsa.json`（绝不覆盖已有或损坏文件）时，才通过 `seedBundledPricingIfMissing` 原子落盘作为初始种子；`readPricingContext` 保持只读本地文件的纯粹语义。
3. **启动零延迟、首屏短等与同步容错**：
   - 首次启动（`startFromSource`）直接 0ms 发起云端拉取，仅 `loader/volatile-update` 保留 `250ms` 防抖；`/stats` 与 `/pricing` 路由在本地镜像缺失时通过 `ensurePricingReady` 最多短等 `1.5s` in-flight 同步，超时则落盘默认种子避免首屏闪烁 `pricing-unavailable`。
   - `syncCloudPricing` 单源超时由 `5s` 放宽至 `10s`，未设显式 `pricingUrl` 时按所选区域优先拉取主镜像并在非 `AssociationError` 失败时自动回退到另一官方镜像（`domestic` <-> `overseas`）。
   - 后台启动同步失败增加有限次退避重试（`5s -> 15s -> 60s`），并在同步或种子落盘成功后调用 `notifyInvalidated()`。

## Alternatives considered

- **在 `readPricingContext` 读取层隐式 fallback 到内置快照** —— 会改变「空数据目录 = `pricing-unavailable` (`missing`)」的底层契约，需要重写大量现有单测并引入运行期双源分支；启动/首次缺失时原子落盘种子保持单文件模型与既有测试契约完全干净。
- **不随包内置快照，只做双镜像回退与 UI 提示** —— 虽能止血误报 Issue，但在校园网/代理拦截或纯离线首次安装场景下用户仍无法立刻计算主流模型费用，且首屏等待失败后依旧不可算价；内置 130KB 官方种子成本极低却能彻底消除冷启动断崖。
- **在 `publish.yml` 发版 CI 中动态拉取外部定价表打包** —— 发版流水线会受外部仓库网络波动影响，且导致发布产物与 git 源码不一致；改为仓库内显式维护 `assets/pricing.default.json` 并用单测门禁校验合法性更可追溯。

## Consequences

- 所得：默认源新装用户在联网、慢网或彻底离线场景下均可立即获得有效定价与真实版本号，不再出现假阳性 `Unknown` 版本 Issue；私有/损坏镜像场景也能在界面通过明确告警条一键重试同步自愈，且完全兼容 [废除手工 pricing.json](2026-09-05-abolish-manual-pricing-json.md) 与 [本地自定义单价补录](2026-12-22-custom-model-pricing.md) 的优先级和指纹重算机制。
- 代价：npm 发布包增加约 130KB（压缩后约 15KB）的 `assets/pricing.default.json`，需在发版前按需运行 `pnpm run update-pricing` 刷新；离线且长期不升级的用户会停留在发版时的种子版本，直至联网同步覆盖。
