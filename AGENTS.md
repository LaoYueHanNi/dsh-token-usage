具有长期决策价值的非平凡变更须在同一个提交里新增或更新 docs/decisions/ 下的决策记录（纯机械/局部及小 UI 调整豁免），规范见 docs/decisions/README.md

除非用户主动申明，禁止打版本（禁止 bump package.json 的 version 或执行发布流程；版本与发布由用户决定）

发版升号时须同步在根目录 CHANGELOG.md 中补充对应版本的更新说明（供 publish.yml 自动同步为 GitHub Release）。

发版打 tag 推送前须在本地先跑全量检查（`pnpm run typecheck && pnpm test`），确认全部通过后再推送，避免直推提交漏测导致 CI / publish 流水线失败。

新增或调整设置/弹窗 UI 时保持紧凑克制：避免堆砌常驻说明小字，解释性文案统一收敛到标题或标签右侧的 `?` 图标并复用插件共有的 `HoverHint`（阻断告警与操作结果仍常驻）；容器与弹窗尺寸按内容密度自然适配，不盲目拉宽或硬设大最小高度。
