# DR: 智谱 GLM 重置卡展示与临期自动兑付

Status: implemented

## Problem

智谱 GLM Coding Plan 个人账号常获赠或持有带过期时间的 5 小时 / 周额度重置卡。此前本插件仅查询主配额窗口（`/api/monitor/usage/quota/limit`），用户无法在 DSH 额度卡片中看到可用重置卡库存与最早过期时间，容易在不知情的情况下让重置卡过期作废。同时，自动兑付重置卡是本插件内极少数会**主动修改上游账号状态且不可撤销**的操作，若缺少严格的 ID 寻址、并发防重、二次确认与降级护栏，可能导致误消耗非目标卡片、多实例重复兑付或拖垮主配额查询。

## Decision

在 `token-usage-quota` 子组件中分层接入智谱 GLM 重置卡展示与临期自动兑付能力，并确立以下安全与架构边界：

1. **只读库存与主配额解耦、静默降级**：
   - `src/quota/adapters/zhipu-reset-cards.ts` 复用现有国内/国际双站（`open.bigmodel.cn` / `api.z.ai`）与无 `Bearer` 前缀的 `Authorization` 请求头，并行请求 `GET /api/biz/customer-package-reset/list?targetType=PERSONAL`。
   - 仅保留 `available === true` 且含合法过期时间（UTC+8 墙上时钟）的卡片，按过期时间升序汇总到 `QuotaSnapshot.resetCards` 可选字段中（向后兼容，无卡时省略）。
   - 该接口属于控制台非公开契约，任何网络、鉴权、HTTP、超时或结构异常均静默降级为 `undefined`，绝不影响主配额查询。
2. **严格按正整数 `recordId` 寻址与周卡优先**：
   - 选卡函数 `pickExpiringGlmResetCard` 仅选择剩余时间 ≤ 提前量（`5m / 1h / 6h / 24h / 72h`）且具备正整数 `recordId` 的可用卡；多张同时到期时优先选周卡（`WEEK`），其次 5 小时卡（`FIVE_HOUR`）。
   - `useGlmResetCard` 在发起 `POST /api/biz/customer-package-reset/use` 前再次强制校验正整数 `recordId`，缺失或非法时直接拒绝调用，防止上游在无 ID 时默认消耗“第一张可用卡”。
3. **默认关闭、二次确认与跨实例防重**：
   - `glmAutoRedeem` 配置默认 `{ enabled: false, before: '5m' }`，存储在 `token-usage-quota` 设置命名空间，通过 `/token-usage/quota/glm-auto-redeem` 读写，并集成在订阅额度查询面板（`GlobalQuotaPanel`）的智谱卡片中，以紧凑开关 + `HoverHint` `?` 提示 + 提前量选择器呈现（不再单独占用主插件设置卡片空间）。
   - 调度器 `src/quota/glm-auto-redeem.ts` 每次实际兑付前强制绕过缓存重读一次最新库存，确认目标 `recordId` 仍可用；兑付后再次重读库存核验结果（兼容网络丢失响应但上游已扣卡的场景）。
   - 在插件数据目录维护 `0600` 权限的原子持久化记录 `glm-auto-redeem.json` 与相邻独占锁文件 `glm-auto-redeem.lock`（记录 `pid`、时间戳与随机 `token`；持有进程已死或超过 3 分钟通过原子 `rename` 接管死锁，释放时核对 `token`），避免多实例并发或重启重复兑付。
4. **双时钟分离与指数退避上限**：
   - 周期刷新、重试退避与配置缓存间隔均使用单调时钟（`performance.now()`），免疫系统时间回拨；过期判断与展示时间使用墙上时钟（`Date.now()`）。
   - 单卡失败按指数退避重试（`1m / 2m / 4m / 8m`），最多尝试 5 次（经共享 journal 跨实例生效），达上限后放弃该卡且不阻塞其余临期卡。

## Alternatives considered

- **默认开启自动兑付**：放弃。自动兑付会直接改变用户上游账号的重置窗口且不可逆，未经真实账号长期实测前默认开启风险过高，应由用户在设置中显式开启。
- **复用主插件 `token-usage` 的 `CardForm` 承载配置**：放弃。配额查询属于独立可关闭子组件 `token-usage-quota`（见 [DR: 配额子组件拆分](../implemented/2026-12-02-quota-subcomponent.md)），沿用自定义配额规则的同款 host 路由模式（`/token-usage/quota/glm-auto-redeem`）能保持子组件边界清晰，关闭配额子组件时自然返回 `disabled`。
- **仅靠内存态防重而不落盘锁与 journal**：放弃。用户可能同时运行多个 DSH 实例或重启服务，缺少跨进程文件锁和持久化重试计数会导致重复兑付或无限重试。

## Consequences

- **所得**：用户在全局配额卡片与输入栏配额弹窗中即可直观掌握 GLM 重置卡库存、最早过期时间/倒计时及近 24h 自动兑付状态；开启后可在临期自动兑付并优先保住周卡；非公开接口波动不会破坏主配额显示。
- **代价**：`token-usage-quota` 新增了一个后台 30s 轻量心跳定时器（静默期零网络请求）以及数据目录下的两个小文件（`glm-auto-redeem.json` 与临时 `glm-auto-redeem.lock`）；若上游未来更改非公开接口字段，库存查询将静默降级直到适配更新。
