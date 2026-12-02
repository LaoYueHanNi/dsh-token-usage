---
name: readme-screenshot-refresh
description: >-
  当 dsh-token-usage 新增界面功能或 UI 改版后，协同更新中英文 README、screenshots.json、决策记录，并通过仓库自带的单脚本批量采集工具（Kimi WebBridge + 网络层 JSON 脱敏 + 元素级 CDP 精准截图）快速生成并验收双语截图。
  触发: 更新README, 刷新截图, 重拍截图, 文档截图同步, README图片
---

# README 说明与双语脱敏截图刷新流程

面向 `dsh-token-usage` 维护者的快速刷新流程：用 **1 条确定性脚本（~30 秒出齐 6 张 / ~9 秒单图重拍）+ 1 轮并行读图验收** 取代多轮手工点击与易反弹的 DOM 脱敏。

核心原则：**真实 `dsh web` 渲染 + 网络层 `fetch` JSON 脱敏（永不反弹）+ 元素级 CDP 精准截图（零侧栏、零发光边、免裁图）+ 逐张视觉验收**。

---

## 一、梳理增量变更（严禁凭记忆写文案）

1. 查询上次刷新截图至今的变更范围：
   ```sh
   git log <上次截图commit>..HEAD --stat
   ```
2. 核对一手来源：`CHANGELOG.md`、`docs/decisions/implemented/*.md`、`src/client/locales.ts` 与改版组件。
3. 明确本轮需要刷新的截图范围（默认 3 组双语共 6 张：`token-usage`、`settings-usage`、`usage-tab`；支持 `--only` 局部重拍）。

---

## 二、一键批量采集双语脱敏截图

### 前置条件
- 本地 `dsh web` 正在运行（默认自动检测已打开的 `http://127.0.0.1:3080/`，也可通过 `--url` 指定）；
- 本机浏览器已连接 Kimi WebBridge 扩展（`http://127.0.0.1:10086`）；
- 若目标功能受默认关闭开关控制（如 Beta 开关），先确认其已在设置中启用，采完后按需还原。

### 执行采集脚本（1 轮出图）

```sh
# 全量刷新 6 张双语图（约 30–35 秒）
node scripts/capture-readme-shots.mjs

# 仅重拍单张或指定语言（约 9 秒）
node scripts/capture-readme-shots.mjs --only usage-tab --lang en

# 手动指定黄金会话或 dsh web 地址
node scripts/capture-readme-shots.mjs --url http://127.0.0.1:3080/ --session-id <sessionId>
```

### 脚本内置保障（无需手工重复）
- **网络层脱敏**：通过 `window.fetch` 拦截 `/token-usage/stats` 响应 JSON，按白名单（`PUBLIC_PROJECTS`）统一替换私人项目名、会话标题、`cwd`、`dataDir`、`staleTools[].targetSummary` 与 `compactionEvents[].faultFiles`，React 轮询/切 Tab/切语言均不会反弹；仅对宿主顶栏会话标题与子会话表做定向标题掩码。
- **消除扩展视觉干扰**：每次 CDP `Page.captureScreenshot` 前自动隐藏 `#kimi-webbridge-agent-visuals`，截完立即恢复，杜绝接管发光边框污染画面。
- **固定视口 + 元素级裁剪**：通过 CDP `Emulation.setDeviceMetricsOverride` 锁定统一桌面宽度与 DPR，并直接按主内容列 / 设置弹窗容器边界截取 PNG，天然避开左侧边栏与账号菜单，无需额外运行裁图脚本。
- **黄金会话自动选择**：自动筛选含上下文体检、多模型构成带与旁路调用的会话，切换到请求序视图并固定自动压缩阈值公式浮层。
- **自动现场还原**：采集完毕自动恢复 `Emulation`、切回原始界面语言，并仅关闭脚本自建的临时页签（保留用户原有页签）。

> **扩展新镜头**：如果新增了脚本尚未覆盖的页面或弹窗（如全新视图、配额面板等），优先把新镜头封装进 `scripts/capture-readme-shots.mjs`，切勿退回多轮 Agent 手工点点点或 `TreeWalker` 全页扫改。

---

## 三、逐张视觉验收（1 轮并行读图）

用 `read_file` **一次性并行读取** 本轮更新的全部 PNG，逐项核对：
- 零隐私泄露：无真实盘符/用户名路径、无非白名单私人项目名、无真实会话/子会话标题、无侧边栏或账号信息露出；
- 视觉与交互态准确：无发光边框、无裁切截断、中英文构图与模式完全对称（例如 `usage-tab` 中英双方均处于「请求序 / Order」且公式浮层完整）。

如发现某张图状态或构图有偏差，修复参数或脚本后用 `--only <name> --lang <zh|en>` 单独重拍该张并复验。

---

## 四、同步双语文档、清单与决策记录

1. **双语对齐**：同步更新 `README.zh.md` 与 `README.md`（Hero、核心特性表、功能正文、配图路径与 `alt`）。
2. **市场截图清单**：如新增或替换核心 showcase 图，同步更新根目录 `screenshots.json`。
3. **决策记录**：非平凡文档或截图/工具链变更，须在 `docs/decisions/implemented/` 新增或更新决策记录并校验：
   ```sh
   node docs/decisions/check.mjs
   git diff --check
   git status -s
   ```
4. **红线约束**：
   - 除非用户主动声明，**禁止修改 `package.json` 版本号**；
   - **严禁将带 `?token=` 的 URL 或本机真实路径写入仓库文件或提交信息**；
   - 是否自动提交及提交风格遵循仓库 `AGENTS.md` 与用户个人提交规范；未获明确批准前先总结变更等待确认。
