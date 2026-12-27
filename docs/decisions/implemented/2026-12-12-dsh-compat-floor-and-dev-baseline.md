# DR: 运行时兼容下限保持 dsh 0.2.1-rc.3，开发依赖对齐 0.3.0-rc.4 并以 CI 双版本矩阵守住两端

Status: implemented

## Problem

DSH 0.3.0-rc.1 发布后，宿主在签名不变的情况下改变了运行时行为（路由准入的认证 peer、`openView` 的 `accepts` 强校验），类型层面还新增了 `SessionOrigin` 的 `'side'`、移除了 `conversation.view` 的 `inject`、`openView` 的 focus 由字符串变为对象、`BuiltinLlmFailureCode` 收窄。

此前仓库的 `engines.dsh`、`peerDependencies` 与 `devDependencies` 全部停留在 `0.2.1-rc.3`，意味着：

- 运行时适配（`bab9f1d`）只能靠 mock 测试证明，从未对着真实的 0.3.0-rc.1 类型与包做过类型检查。
- 若直接把下限抬到 0.3.0-rc.1，仍在使用 0.2.x 宿主的用户将无法安装。
- 若只升开发依赖而不守住旧版本，0.2.x 的类型层面兼容会悄悄回退。

## Decision

> [!NOTE]
> 本决策中的运行时兼容下限（第 1 条）、开发依赖基线（第 2 条）、第 3 条中的 `as never` 与 `conversation.view` 宽松包装，以及 CI 矩阵旧版本项（第 4 条）已于 2026-12-27 由 [DR: 废弃 DSH 0.2.x 运行时支持、迁移 LLM 类型声明并升级开发基线至 0.4.0-rc.1](../implemented/2026-12-27-drop-dsh-0-2-runtime-and-upgrade-baseline.md) 取代。第 5 条（`@deepseek-ai/*` 免于 `minimumReleaseAge` 冷却）与第 3 条中的 `origin: string` 放宽仍然生效。

1. **运行时下限不变，多段预发布区间消除 plain semver 漏判**：`package.json` 的 `engines.dsh` 保持 `>=0.2.1-rc.3`，4 个 `@deepseek-ai/dsh-*` 的 `peerDependencies` 声明为 `>=0.2.1-rc.3 <0.2.2-0 || >=0.2.2-0 <0.2.3-0 || >=0.2.3-0 <0.3.0-0 || >=0.3.0-0 <0.4.0-0 || >=0.4.0-0 <0.5.0-0`（2026-12-26 随 [DSH 0.4.0-alpha.2 兼容与失准修复](./2026-12-26-dsh-0-4-compat-adaptation.md) 扩展至 `0.4.x`）。旧写法 `>=0.2.1-rc.3 || >=0.3.0-rc.1` 在 npm/pnpm 默认 plain semver（不带 `includePrerelease`）下仅匹配同 `[major, minor, patch]` 元组的预发布版，导致 `0.2.2-rc.*`、`0.2.3-alpha.*`、`0.3.0-alpha.1` 被误判不满足；多段预发布区间显式覆盖 `0.2.1-rc.3+`、`0.2.2`、`0.2.3`、`0.3.x` 与 `0.4.x` 预发布及正式版（README 徽章与 "Requires dsh `0.2.1-rc.3` or newer" 同步不变）。
2. **开发依赖基线升到 `0.3.0-rc.4`**：`devDependencies` 中所有精确钉死的 `@deepseek-ai/dsh-*` 随宿主升级至 `0.3.0-rc.4`，类型检查与测试以当前新宿主为准，使新宿主的类型漂移第一时间暴露。
3. **类型层面放宽而不改运行时**，让同一份源码在两代宿主下都通过类型检查：
   - `origin` 在 [src/sync.ts](../../../src/sync.ts) 与 [src/client/session-stats.ts](../../../src/client/session-stats.ts) 中由 `'subagent'` 放宽为 `string`，仅在等于 `'subagent'` 时才处理，新增的 `'side'` 等取值一律不计入子代理。
   - [src/budget-guard.ts](../../../src/budget-guard.ts) 对旧版 `new LlmError(message, code)` 路径的错误码做 `as never` 断言，绕过新版 `BuiltinLlmFailureCode` 收窄。
   - [src/client/index.ts](../../../src/client/index.ts) 的 `conversation.view` 经由宽松签名注册，因为 0.3 类型里已无 `inject` 且 `openView` 的 focus 是对象，而 0.2.x 仍依赖 `inject` 与字符串 focus；运行时逻辑保持不变。
4. **CI 跨代兼容矩阵**（[.github/workflows/ci.yml](../../../.github/workflows/ci.yml)）：同一份源码分别在 `devDependencies` 为 `0.2.1-rc.3`（下限，删除锁文件后重新解析）、`0.3.0-rc.4`（锁文件开发基线，严格 `--frozen-lockfile`）与 `0.4.0-alpha.2`（0.4 预发布线，重新解析）三组下跑 typecheck 与 test。
5. **`@deepseek-ai/*` 免于 `minimumReleaseAge` 冷却**（[pnpm-workspace.yaml](../../../pnpm-workspace.yaml)）：`minimumReleaseAgeExclude` 由 pnpm 升级时自动追加的 145 条 `name@version` 精确条目，收敛为一条 `'@deepseek-ai/*'` 通配符。实测精确条目在 pnpm 11.8.0 的锁文件校验中对新发布的 0.3.0-rc.1 不生效（72 项仍报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`），而通配符通过；`@deepseek-ai/*` 是宿主官方包，发布即信任，也避免每次升级都堆积条目。
6. **何时抬高下限**：兼容 0.2.x 是有成本的（类型放宽、运行时分支、双路径测试）。当后续出现重大变更使这套兼容层难以维持——例如宿主彻底移除旧注册方式（`conversation.view` 的 `inject`）、旧路由准入或旧 focus 协议已无法用小范围分支兼容，或新特性必须依赖仅 0.3+ 才有的宿主能力——就应抬高 `engines.dsh` 与 `peerDependencies` 下限到相应版本，同步更新 README 徽章与说明、删除旧宿主分支与矩阵中的旧版本项，并另写决策记录取代本条中的下限部分。

## Alternatives considered

- **把 `engines.dsh`、`peerDependencies` 一并升到 0.3.0-rc.1**：实现最省事、可删除兼容分支，但会把 0.2.x 宿主用户挡在安装之外，而目前适配代码以很小的代价就能同时覆盖两代宿主，收益不抵代价。
- **只升 `devDependencies`，不加 CI 矩阵**：开发期对着新类型检查没问题，但下限版本的类型层面兼容失去把关，回退只能靠人工发现。
- **CI 中用 `pnpm.overrides` 切换版本**：需要额外维护一张覆盖表，版本信息分散在配置里；直接回写 `devDependencies` 的精确版本更直观，与基线 leg 的安装路径一致。
- **继续沿用 pnpm 自动追加的精确版本排除条目**：实测对新发布的包在锁文件校验中不生效，且每次升级都要提交一大批条目。
- **临时把 `minimumReleaseAge` 调为 0**：会同时放开所有第三方包的冷却保护，范围远大于需要信任的官方包。
- **用 `any` 全面放宽新旧签名差异**：只在无法同时满足两代类型的唯一一处（`conversation.view` 注册）使用宽松签名；其余用精确的小放宽（`origin: string`、一处 `as never`），保留类型检查对其余代码的作用。

## Consequences

- 获得：0.2.x 与 0.3.0-rc.4 宿主（含各类中间预发布版本）均受支持，用户无需因升级宿主而被迫升级本插件；新宿主的类型漂移在开发与 CI 中立刻可见。
- 代价：
  - 兼容层长期存在，`origin: string`、`as never`、`conversation.view` 宽松注册三处类型放宽需要在下限抬高后清理。
  - 测试里 `openView` 仍用字符串 focus，0.3 的对象 focus 路径未被单测覆盖，需要在真实 0.3 宿主中手验。
  - CI 下限 leg 会重新解析依赖，传递依赖版本可能随上游发布而漂移；新发布的 dsh 包会受 `minimumReleaseAge` 约束，基线 leg 需等冷却期后才能在 CI 通过。
  - `@deepseek-ai/*` 发布即信任，意味着官方包被劫持或误发布时不会被冷却期拦下；第三方包的冷却保护不受影响。
- 重新审视条件：见 Decision 第 6 条。
