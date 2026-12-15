---
name: readme-screenshot-refresh
description: >-
  当 dsh-token-usage 新增界面功能或 UI 改版后，协同更新中英文 README、screenshots.json、决策记录，并通过仓库自带的单脚本批量采集工具（Kimi WebBridge + 黄金 Demo 数据集 / 网络层脱敏 + 1:1 CSS 像素 CDP 截图）快速生成并验收双语截图。
  触发: 更新README, 刷新截图, 重拍截图, 文档截图同步, README图片
---

# README 说明与双语脱敏截图刷新流程

面向 `dsh-token-usage` 维护者的快速刷新流程：用 **1 条确定性脚本（`--demo` 默认 ~60 秒出齐 12 张 / ~15 秒单组双语重拍）+ 1 轮并行读图验收** 取代多轮手工点击与易反弹的 DOM 脱敏。

核心原则：**真实 `dsh web` 渲染 + 确定性黄金 Demo 数据源（支持 `--real` 网络层脱敏）+ 1:1 CSS 像素 CDP 裁切（零侧栏、零发光边、免后置裁图）+ 逐张视觉验收**。

---

## 一、梳理增量变更（严禁凭记忆写文案）

1. 查询上次刷新截图至今的变更范围：
   ```sh
   git log <上次截图commit>..HEAD --stat
   ```
2. 核对一手来源：`CHANGELOG.md`、`docs/decisions/implemented/*.md`、`src/client/locales.ts` 与改版组件。
3. 明确本轮需要刷新的截图范围（当前全量 6 组双语共 12 张，支持 `--only` 局部重拍）：
   - `token-usage`（主列全宽大屏）
   - `settings-usage`（设置页 Token 用量页）
   - `usage-tab`（单会话用量页签）
   - `pricing-table`（实时定价表与别名弹窗）
   - `peak-pricing`（费用卡峰谷拆解浮窗 + 北京时间阴影趋势图）
   - `composer-pill`（输入栏实时峰谷药丸与用量明细浮窗特写）
   - `annual-report`（限时年度报告扇形牌组；仅 `--demo`，季节性 README 展示与清理规则见 docs/decisions 中的年度报告记录）

---

## 二、一键批量采集双语脱敏截图

### 前置条件
- 本地 `dsh web` 正在运行（默认自动检测已打开的 `http://127.0.0.1:3080/`，也可通过 `--url` 指定；如需截上下文体检卡片请确认设置中已开启 Beta 开关）；
- 本机浏览器已连接 Kimi WebBridge 扩展（`http://127.0.0.1:10086`）；
- **Windows 保活注意**：在 Windows 下运行 `kimi-webbridge.exe start` 时，普通短命命令退出后 Job Object 会随带关闭刚启动的守护进程。自动化场景需先用常驻守护任务拉起扩展服务保持 `127.0.0.1:10086` 在线，全部采图完成后再结束守护任务。

### 执行采集脚本（1 轮出图）

```sh
# 默认 --demo 模式：冻结周五北京时间峰时并注入黄金账本，全量刷新 6 组 12 张双语图
node scripts/capture-readme-shots.mjs --url "http://127.0.0.1:3080/?token=<TOKEN>"

# 仅重拍单个或指定镜头/语言（约 15–30 秒）
node scripts/capture-readme-shots.mjs --only peak-pricing,composer-pill --lang zh

# 切回 --real 模式采集本机真实数据（自动启用白名单与标题脱敏）
node scripts/capture-readme-shots.mjs --real --only usage-tab --session-id <sessionId>
```

### 脚本内置保障（无需手工重复）
- **确定性黄金 Demo 数据 + 时钟冻结（默认 `--demo`）**：由 `scripts/demo-fixture.mjs` 提供可对账账本并将客户端 `Date` 冻结于 `2026-10-30T10:42:00+08:00`（周五上午峰时，确保稳定呈现峰/谷双色柱、北京时间阴影带、错峰省钱、旁路 `aux.cost`、工作集缺页审计与转谷倒计时），拦截 `/token-usage/stats`、`/token-usage/context-health` 与 `/token-usage/config`，彻底杜绝非峰时缺样本与私人项目泄露。
- **`--real` 网络层脱敏**：切换 `--real` 时，通过 `window.fetch` 拦截 `/token-usage/stats` JSON 并按 `PUBLIC_PROJECTS` 白名单替换私人项目名、会话标题、`cwd`、`dataDir`、`staleTools[].targetSummary` 与 `compactionEvents[].faultFiles`，React 重渲染不反弹。
- **消除扩展视觉干扰**：每次 CDP `Page.captureScreenshot` 前自动隐藏 `#kimi-webbridge-agent-visuals`，截完立即恢复。
- **1:1 CSS 像素 CDP 裁切 + 侧边栏稳态**：锁定 `1660px` 视口、`DPR 1.5` 并传 raw 1:1 CSS 像素坐标给 `Page.captureScreenshot`（**切勿乘以 `cssW / dipW` 等 DPI 缩放比**，否则高缩放屏幕会裁切右缘约 20%）。采集期间保持左侧边栏稳态展开，直接按 `[data-sidebar-scrollport]` 右缘锚定右侧主列，避免展开/折叠动画抖动。
- **对话框与特写背景隔离**：`composer-pill` 等浮层特写只保留目标弹窗（`aria-label="用量明细"` / `"Usage details"`）与 `height <= 72px` 的底部状态条，按侧边栏右缘递归隐藏右侧其余节点（兼容 `display: contents`），并在 `finally` 块无损恢复 DOM，杜绝私人聊天记录从背景透出。
- **自动现场还原**：采集完毕恢复 `Emulation`、切回原始界面语言并关闭临时工作页签。

> **扩展新镜头**：新增独立视图或弹窗时，优先在 `scripts/demo-fixture.mjs` 补充配套展示数据并在 `scripts/capture-readme-shots.mjs` 封装对应镜头，切勿退回多轮 Agent 手工点击或仅靠图片裁剪。

---

## 三、逐张视觉验收（1 轮并行读图）

用 `read_file` **一次性并行读取** 本轮更新的全部 PNG，逐项核对：
- **零隐私泄露**：无真实盘符/用户名路径、无非白名单私人项目名、无真实会话/子会话标题、无左侧边栏露出；浮层特写（`composer-pill`、`peak-pricing`）背景无宿主私密对话文本残留。
- **视觉与数据完整**：无右缘裁切截断、无扩展发光边框、旁路 `aux.cost` 等字段无 `NaN`/占位符、中英文构图与关键数字严格对称；`peak-pricing` 与 `usage-tab` 清晰呈现峰/谷双色柱与北京时间峰时阴影带，`composer-pill` 正确显示当前倍率与转谷倒计时。

如某张图构图或局部元素异常，修复脚本后使用 `--only <name>` 单独重拍并复验即可。

---

## 四、同步双语文档、清单与决策记录

1. **双语对齐**：同步更新 `README.zh.md` 与 `README.md`（Hero、核心亮点、功能正文、配图路径与 `alt`；小尺寸特写如 `composer-pill` 使用原宽度 `width="348"` 居中避免拉伸糊化）。
2. **市场截图清单**：如新增或调整核心 showcase 图，同步更新根目录 `screenshots.json`。
3. **决策记录与校验**：非平凡文档或截图/工具链变更，须在 `docs/decisions/implemented/` 新增或更新决策记录并执行：
   ```sh
   node docs/decisions/check.mjs
   git diff --check
   git status -s
   ```
4. **红线约束**：
   - 除非用户主动声明，**禁止修改 `package.json` 版本号**；
   - **严禁将带 `?token=` 的 URL 或本机真实路径写入仓库文件或提交信息**；
   - 是否自动提交及提交风格遵循仓库 `AGENTS.md` 与用户个人提交规范；未获明确批准前先总结变更等待确认。
