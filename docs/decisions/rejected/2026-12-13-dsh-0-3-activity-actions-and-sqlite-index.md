# DR: 0.3.0+ 能力演进索引：会话活动项动作与可选 SQLite 派生索引

Status: rejected — 0.3.0-rc.1 实际无 conversation.session.panel.activity.item.actions 插槽且现有三处入口已覆盖主动压缩；常态冷启动已由 rollup.json 与 record-cache 承接，待出现实测瓶颈再重评 SQLite

## Problem

DSH `0.3.0-rc.1` 新增了两项与 `dsh-token-usage` 长期体验直接相关的宿主能力：
1. 前端插槽 `conversation.session.panel.activity.item.actions`，允许在会话面板的活动项行上挂载快捷动作；目前本插件的 Context Health 告警与压缩建议仍停留在独立面板或用量浮层内，未融入会话活动流。
2. 上游引入 SQLite 会话持久化与查询基础设施；当前本插件使用 JSONL 作为权威账本（支持自定义 `dataDir` 与离线迁移），在超长历史账本聚合（按日/按项目/按模型统计）场景下，冷启动全量扫描 JSONL 的开销会随记录数线性增长。

这两项均属于增强型演进，不阻塞 `0.3.0-rc.1` 兼容适配，但需要形成清晰索引与架构边界，避免后续重复调研或破坏现有 JSONL 权威账本与 `0.2.1-rc.3` 兼容契约。

## Proposal

将两项增强作为独立后续迭代项登记在案，按需分期推进：

1. **接入 `conversation.session.panel.activity.item.actions`（Context Health 快捷动作）**：
   - 在宿主存在会话面板活动注册能力（0.3+）时，将 Context Health 的主动压缩/清理建议暴露为会话活动项及对应快捷动作；在 0.2.x 宿主下静默降级，不改变现有 `TokenUsageSection` 与 `UsageDock` 入口。
2. **引入可选 SQLite 派生索引加速层**：
   - 严格保持 JSONL 为唯一权威账本（source of truth），不替换落盘格式，也不破坏自定义 `dataDir` 迁移与多端同步能力。
   - 仅将 SQLite 作为可重建的本地派生索引/缓存（记录 JSONL 文件偏移或 mtime/size 水位），索引损坏或缺失时自动从 JSONL 全量重建，并对 `dataDir` 搬迁执行同步清理或重建。

## Alternatives considered

- **直接用 SQLite 替换 JSONL 作为主存储**：破坏既有账本格式、人工可读性与跨目录搬迁契约，且在 0.2.x 与 0.3.x 共存期间引入高风险迁移成本，故否决。
- **在 0.3.0-rc.1 适配阶段直接一并落地**：范围过大，容易把兼容修复与新功能耦合在同一轮变更中，不利于独立验证与回滚。

## Acceptance criteria

- 活动项动作：在支持 `conversation.session.panel.activity.item.actions` 的宿主上可从活动项直接触发 Context Health 查看或压缩引导；在不支持该插槽的旧宿主上无报错且原有入口完整可用。
- SQLite 派生索引：删除索引文件后重启可 100% 从 JSONL 还原一致统计结果；大账本（万级记录）冷启动聚合耗时显著下降；`dataDir` 迁移测试全绿。

## Risks

- 引入 SQLite 依赖需评估 Node 内置 `node:sqlite`（Node 22/24 实验性 API）与原生绑定在不同宿主版本、操作系统及打包链路下的可用性与兼容成本。
- 活动项注册若设计过频，可能给会话面板带来视觉噪音，需设定明确的阈值触发条件。
- 本轮主动延后两项实现，仅保留此索引提案供后续排期拆分。
