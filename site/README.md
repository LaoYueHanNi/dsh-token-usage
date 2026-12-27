# dsh-token-usage 宣传站

独立于主插件的三页静态宣传站（Vite + React 19 + TypeScript），通过 `.github/workflows/pages.yml` 自动部署至 GitHub Pages。

## 页面结构

- `/`：主宣传页（居中 Hero、4 大痛点自动步进剧情演示舞台、19 家配额矩阵、B 站双宣传片与章节时间轴、5 项隐私安全边界、最新更新摘要、三 Tab 终端安装）
- `/showcase/`：实机截图画廊（20 张实机图、分类筛选、交替大图排版、支持中/英对比与 1:1 缩放的专业灯箱）
- `/changelog/`：完整更新日志独立页（编译期自动解析根目录 `CHANGELOG.md`，支持实时搜索与左侧粘性版本目录）

## 单源事实（SSOT）自动同步

通过 `site/vite.config.ts` 的 `repoAssetsPlugin` 与 `virtual:changelog`，构建与开发均直接消费根目录文件，无需手工同步副本：
- `package.json` → 自动读取版本号、包名、最低 DSH 宿主要求
- `assets/pricing.default.json` → 自动统计内置模型数量
- `CHANGELOG.md` → 编译期全量解析为独立更新日志页与首页最新更新摘要
- `docs/images/` 与 `icon.svg` → 开发/预览直出，构建复制至 `dist/screenshots/` 与 `dist/icon.svg`

## 本地开发与预览

```sh
cd site
pnpm install
pnpm run dev        # 启动开发服务（修改根目录 CHANGELOG.md 自动热重载）
pnpm run build      # 类型检查 + 三页静态构建至 site/dist/
pnpm run preview    # 本地预览构建产物（http://127.0.0.1:4173/dsh-token-usage/）
```

## 首次开启 GitHub Pages（重要：放行 tag 部署）

1. 在 GitHub 仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
2. 由于 `.github/workflows/pages.yml` 仅在推送正式版本 tag（如 `v0.5.12`，自动跳过 `-alpha.*` 等预发布 tag）或手动触发时发布，请在 **Settings → Environments → `github-pages` → Deployment branches and tags** 中添加允许的 tag 规则（如 `v*`、`[0-9]*`），或改为 **No restriction**；否则 GitHub 默认只放行 `main` 分支，推送 tag 时会被环境规则拦截。
3. 首次上线或日常只改网站不发版时，可在 GitHub **Actions → `pages` → Run workflow** 手动触发一次，即可访问：

`https://laoyuehanni.github.io/dsh-token-usage/`
