具有长期决策价值的非平凡变更须在同一个提交里新增或更新 docs/decisions/ 下的决策记录（纯机械/局部及小 UI 调整豁免），规范见 docs/decisions/README.md

除非用户主动申明，禁止打版本（禁止 bump package.json 的 version 或执行发布流程；版本与发布由用户决定）

发版升号时须同步在根目录 CHANGELOG.md 中补充对应版本的更新说明（供 publish.yml 自动同步为 GitHub Release）。

每次推送前（包括普通 `git push` 与发版打 tag）均须在本地先跑通 CI 检查：`pnpm run ci:local`（会先执行基线 `typecheck && test`，再复用 `~/.cache/dsh-token-usage/ci-compat/<version>` 持久化环境执行 `.github/workflows/ci.yml` 中的下限兼容矩阵，并自动清理已不在矩阵中的过期版本缓存）；仅改纯文档或无需测试的静态文件时可免跑，局部快速自查可用 `pnpm run ci:local -- --base`。缓存状态与手动清理分别使用 `pnpm run ci:local -- --status` / `--clean`。

新增或调整设置/弹窗 UI 时保持紧凑克制：避免堆砌常驻说明小字，解释性文案统一收敛到标题或标签右侧的 `?` 图标并复用插件共有的 `HoverHint`（阻断告警与操作结果仍常驻）；容器与弹窗尺寸按内容密度自然适配，不盲目拉宽或硬设大最小高度。
