# DR: 单主干 `main` 承载 `latest` / `alpha` 双通道发布

Status: implemented

## Problem

`context-health` 子组件化与主动压缩协同改动面大（49 文件、+11,380/−200，触及 32 个核心热文件），需要先向愿意尝鲜的用户发布公开预览版收集反馈，同时不能让安装 `latest` 的稳定用户被动升级到预发布版本。

原有 `.github/workflows/publish.yml` 将所有带 `-` 的预发布版本一律挂到 `next` dist-tag，且未校验发布 tag 是否指向 `main`；若为此另开长期并行的 `alpha/0.5` 分支，则 `main` 上任何核心文件改动都容易与 32 个热文件反复产生合并冲突，对单人维护仓库得不偿失。

## Decision

采用与 DeepSeek Harness 一致的**单主干线性演进 + 多 dist-tag 分流**发布模型：

1. **单主干 `main`，不维护长期 `alpha/*` 分支**：所有特性（含默认关闭开关的实验能力）直接合入 `main`，版本号单向推进：`0.5.0-alpha.1` → `0.5.0-alpha.2` → … → `0.5.0`。若 `0.5.0` 转正前确需紧急修复 `0.4.25`，临时从 `v0.4.25` tag 切 hotfix 分支处理。
2. **复用现有 `.github/workflows/publish.yml`**：npm Trusted Publishing 按 workflow 文件名绑定，不新增 workflow 文件。`publish.yml` 改为：
   - `actions/checkout@v4` 使用 `fetch-depth: 0` 拉全历史；
   - 新增「校验 tag 指向 `main` 分支」步骤（锚定正则 `^ *origin/main$`，避免子串误匹配）；
   - dist-tag 映射：`*-alpha.*` 挂 `--tag alpha`，其余 `*-*`（如 `-beta.N` / `-rc.N`）沿用 `--tag next`，正式版不传 `--tag` 默认走 `latest`。
   - 不复用已于 2026-09-28 清理的历史 `dsh-alpha` 标签命名。
3. **局部修订 2026-09-28 决策第 1 条（`alpha.N → 0.5.0` 同号转正边界）**：对 `docs/decisions/implemented/2026-09-28-release-beyond-rc-occupied-number.md` 第 1 条补充细化——`0.5.0-alpha.1` 进入 registry 后，`0.5.0` 归属当前功能线；允许在**最后一个 alpha 与正式版内容完全一致（仅版本号与 CHANGELOG 差异）**的前提下同号转正为 `0.5.0`；若内容漂移或该功能线被放弃，则仍按原决策顺延新号、永不复用。正式版 `0.5.0` 发布后清理旧的 `alpha` dist-tag，防止标签倒挂。

## Alternatives considered

- **双分支并行（`main` 发 `0.4.x` + 长驻 `alpha/0.5` 发 `0.5.0-alpha.N`）** —— 可在 alpha 期间持续发 `0.4.26`，但本次改动触及 32 个核心热文件，单人维护双线合并冲突成本高于收益；且 `contextHealthEnabled` 与 `activeCompaction.enabled` 均默认关闭，合入 `main` 对老用户行为零影响。输。
- **独立的 alpha npm 包名** —— `cordis.patch.yml`、locale、图标、client inject 均需复制，配置不共享，双包同时挂载还会冲突。输。
- **新增独立 `publish-alpha.yml` workflow** —— 需在 npmjs.com 额外登记 Trusted Publisher，且存在双触发竞争与重复维护。输。
- **复用 `next` 承载 alpha** —— `next` 历史上用于 rc/候选版，混用后无法从 dist-tag 区分通道语义。输。

## Consequences

- 换来：零分支同步与解冲突成本；`latest` 稳定用户在 `0.5.0` 转正前停留在 `0.4.25` 不会被动升级；尝鲜用户可通过 `@alpha` 显式安装并正常接收 `alpha.2 > alpha.1` 升级提示。
- 代价：`0.5.0` 转正前 `main` 上不再常规发布 `0.4.26`，期间的新功能与修复随 `0.5.0-alpha.N` 一同演进；装了 `@alpha` 的用户不会收到降级提示，回退 `latest` 需在 README 中明确指引并提示重启 DSH。
