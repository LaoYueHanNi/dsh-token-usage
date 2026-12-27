# DR: 独立宣传站与 GitHub Pages 自动部署架构

Status: implemented

## Problem

插件具备丰富的本地计费、发前缓存丢失预警、上下文体检与 19 家多厂商配额能力，仅靠 GitHub README 难以直观展示「没装插件时的痛点现场 → 装上插件后的动态解决过程」，访客浏览大量实机截图和历史版本日志也缺少专业灯箱与检索体验。需要一个可部署在 GitHub Pages 的独立宣传站，同时严禁污染主插件的 npm 发包体积、根目录依赖树及 `dsh 0.3 / 0.4` 宿主兼容矩阵 CI，并确保发版升号或更新日志后站点无需手工搬运即可自动同步。

## Decision

在仓库根目录新增完全隔离的 `site/` 子工程，采用 Vite + React 19 + TypeScript 三页静态构建，并通过官方 GitHub Actions 工作流发布至 GitHub Pages：

1. **工程与依赖严格隔离**：`site/` 维护独立的 `site/package.json`、`site/pnpm-workspace.yaml` 与 `site/pnpm-lock.yaml`，不纳入根 `package.json` 的 `files` 发布白名单，也不向根目录 `devDependencies` 添加建站依赖，避免干扰 `.github/workflows/ci.yml` 的宿主版本矩阵回写与 `pnpm publish`。
2. **三页物理入口消除子路径刷新 404**：
   - `index.html`（`/`）：主宣传页，含居中 Hero、4 个基于 `DemoStage` + `useStepper` 的自动步进剧情演示舞台（账单还原与峰谷、45 天缓存生存拟合与发前无缓存、5 桶上下文体检与图片省流、侧栏/右栏停靠与 52 周热力图）、19 家配额矩阵、B 站双宣传片与章节时间轴、5 项隐私安全边界、最新更新摘要及三 Tab 终端安装区。
   - `showcase/index.html`（`/showcase/`）：专门的实机截图画廊页，收录 13 组双语文档图与 7 张 2K 重点特性图，支持分类筛选与专业灯箱（中/英文截图切换、1:1 缩放、缩略图条、键盘导航）。
   - `changelog/index.html`（`/changelog/`）：独立完整更新日志页，支持关键词搜索、左侧粘性版本目录与全历史版本时间线。
3. **Vite 插件驱动的单源事实（SSOT）零手工同步**：
   - `site/vite.config.ts` 内置 `repoAssetsPlugin`，直接把根目录 `docs/images/` 与 `icon.svg` 映射为 `/screenshots/*` 和 `/icon.svg`（开发/预览实时直出，构建复制至 `dist/`，不在仓库重复提交双语截图副本）。
   - 提供 `virtual:changelog` 虚拟模块，经 `site/changelog-parser.ts` 在编译期全量解析根目录 `CHANGELOG.md`（开发态监听变更自动重载），并通过 `define` 注入 `package.json`（版本号、包名、`engines.dsh`）与 `assets/pricing.default.json`（内置模型总数）。
   - 来自未入库目录 `promo-video/` 的 19 个厂商 SVG Logo（`site/public/assets/providers/`）与 7 张 2K 重点特性图（`site/public/shots/latest/`）收敛入 `site/public/`。
4. **GitHub Actions 官方 Pages 部署（按正式发版 tag 触发）**：新增 `.github/workflows/pages.yml`，对齐 `publish.yml` 的版本 tag 约定，仅在推送正式版本 tag（`v*`、`[0-9]*` 且通过 `!*-*` 排除 `-alpha.*` 等预发布 tag）或手动 `workflow_dispatch` 时触发，避免日常 `main` 推送反复重建站点，亦避开 `publish.yml` 用默认 `GITHUB_TOKEN` 创建 Release 不触发 `on: release` 的限制。通过 `configure-pages` + `upload-pages-artifact` + `deploy-pages` 发布，不维护 `gh-pages` 产物分支。

## Alternatives considered

- **直接在根目录混用 Vite / 文档框架（如 VitePress）**：会在根 `package.json` 引入大量构建依赖，拉长 `ci.yml` 中 `dsh 0.3.0-rc.4` 重解析安装耗时，并增加与主插件 TypeScript/React 版本冲突的风险。
- **把更新日志和版本摘要写死在前端文件或靠额外预生成脚本拷贝**：容易在发版后失同步，且需要额外管理忽略产物；改为 Vite 插件直出静态资产 + `virtual:changelog` 虚拟模块，零中间文件且开发态热更新。
- **单页应用（SPA）配 `history` 路由或 `hash` 路由**：GitHub Pages 原生不支持 SPA 路径重写，多页物理 HTML 入口让 `/showcase/` 与 `/changelog/` 在子路径 `/<repo>/` 下天然支持直链分享与刷新。
- **直接内嵌 `promo-video/` 渲染的 MP4 视频**：数个 2K MP4 体积达数十 MB，拖慢仓库与首屏；首页用轻量自动步进动画重演痛点与解法，再以 B 站双片卡片承接完整 2K 60fps 实录视频，兼顾加载速度与观感。

## Consequences

- **所得**：宣传站与主插件完全解耦，发包体积与主 CI 耗时零增加；发版升号、写 `CHANGELOG.md`、更新定价种子或刷新 README 截图后，站点零手工同步即自动构建发布；首页自动剧情演示动画与三页独立结构显著提升观感与信息层次。
- **代价**：需要在 GitHub 仓库 Settings → Pages 中将 Source 切换为 **GitHub Actions** 并在 **Settings → Environments → `github-pages`** 的 Deployment branches and tags 放行 `v*` / `[0-9]*` tag 规则（或设为 No restriction），避免默认仅允许 `main` 拦截 tag 部署；`site/` 需维护独立的一份 `pnpm-lock.yaml` 与 7 张暂未并入 README 的 2K 截图（后续若合入 `docs/images/`，可直接切到 `screenshots/` 并移除 `site/public/shots/latest/` 对应副本）。

## Testing

- `cd site && pnpm run build` 验证 TypeScript 类型检查、`virtual:changelog` 解析、三页打包与 `dist/screenshots/` 复制全部通过。
- 本地启动 `vite preview` 校验 `/`、`/showcase/`、`/changelog/`、全部 JS/CSS bundle、19 个厂商 SVG 及全部双语/2K 实机图均返回 HTTP 200。
- 根目录执行 `node docs/decisions/check.mjs` 确认决策记录门禁通过。
