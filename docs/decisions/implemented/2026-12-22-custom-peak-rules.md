# DR: 自定义峰谷窗口、UTC 时区偏移与低谷日期（按来源 + 模型覆盖）

Status: implemented

## Problem

此前本插件的峰谷计费与提醒仅从云端镜像 `pricing.ccsa.json` 按模型维度读取，且所有每日峰谷槽位统一写死为北京时间（`UTC+8`）。实际使用中存在三类刚需无法满足：

1. **渠道级差异化峰谷**：中转站、代理渠道或自建网关常使用与官方不同的峰谷时段、时区（如 `UTC+0` / `UTC-5`）或活动低谷日，甚至对原本平价的模型设置自定义峰谷倍率。
2. **海外时区与自定义低谷日期**：非 UTC+8 时区或存在额外节假日/周末/活动全天低谷的场景下，用户需要灵活覆盖时区与低谷日期，而不丢失官方节假日日历。
3. **口径一致性与低噪音体验**：计价汇总、消费预算、趋势图峰谷背景带、输入栏药丸倒计时及主动轻提醒必须消费同一套解析后的峰谷规则；同时，管理界面需直接呈现云端默认只读区间供参考，并保持设置卡片与弹窗克制无噪音。

## Decision

1. **配置归属与四级作用域覆盖（[src/peak-rules.ts](../../../src/peak-rules.ts)、[src/index.ts](../../../src/index.ts)）**：
   - 在 `Config` 中新增 `.volatile()` 可选数组字段 `peakRules?: PeakRuleOverride[]`，与 `budget`、`excludedCostProviders`、`providerCostMultipliers`、`alerts` 统一归属插件配置体系，复用宿主持久化、只读权限控制与 `loader/volatile-update` 零重启热更新。
   - 按四级优先级唯一命中：`来源 + 模型` > `仅来源` > `仅模型` > `全局默认` > 云端官方默认（`UTC+8`）；`validatePeakRulesConfig` 严格拒绝重复 ID、重复作用域、非 15 分钟步长或越界的 UTC 偏移、零长度窗口、非法公历日期、`offDays`/`workDays` 交集以及越界倍率。
   - **仅定义高峰时段**（其余时段自动按低谷计费），支持多段与跨午夜窗口自动拆分合并；默认继承云端官方节假日日历（用户显式 `offDays` 优先于官方 `workDays`）；支持可选 `peakMultiplier`（缺省沿用云端峰价，平价模型未配倍率时保持平价无副作用）。
2. **槽位级时区与全链路单一真相源（[src/wire.ts](../../../src/wire.ts)、[src/pricing.ts](../../../src/pricing.ts)、[src/stats.ts](../../../src/stats.ts)、[src/stats-route.ts](../../../src/stats-route.ts)、[src/alerts.ts](../../../src/alerts.ts)）**：
   - 在 `DailySlot` 与 `ActivePeakSchedule` 上增量扩展可选 `tzOffsetHours?: number`（缺省回退 `UTC+8`）与 `provider?: string`，升级 `matchingDailySlot`、`peakWindowsInEpochSpan`、`peakScheduleStatus` 按槽位各自偏移运算，原生支持单张趋势图混合多时区规则。
   - `PricingContext.ratesForModel(name, provider?)` 按 `(provider, canonicalModelId, rawName)` 派生并缓存生效 `ModelRates`（保持 `PricingContext.models` 纯净为云端官方规则）；启用规则的规范化语义哈希并入 `PricingContext.fingerprint`（无启用规则时保持既有指纹零重建），变更时自动触发 `rollup.json` 重建且绝不改写原始 JSONL 账本。
   - 透传 `peakRules` 与 `provider` 至统计汇总、预算熔断、活跃洞察、单会话请求池、账单分享、年度报告、CSV 导出及 Agent 工具；`WholeStatsPayload` 增量下发服务端按当前筛选条件解析合并好的 `activePeakSlots`；单会话药丸倒计时与主动轻提醒同步遵循生效规则的 `tzOffsetHours` 与 `provider` 去重键。
3. **克制管理弹窗与云端默认只读展示（[src/client/TokenUsageCard.tsx](../../../src/client/TokenUsageCard.tsx)、[src/client/PeakRulesDialog.tsx](../../../src/client/PeakRulesDialog.tsx)、[src/client/card-form.ts](../../../src/client/card-form.ts)）**：
   - 在 `TokenUsageCard` 增加「峰谷时段与时区」紧凑摘要行，点击打开单层切换的 `PeakRulesDialog`（列表态 ↔ 编辑态）；全部解释性说明统一收纳至圆形 `?` `HoverHint`，不摊放冗长内联提示。
   - 列表下方展示从 `/token-usage/pricing` 动态读取并按规则签名分组的 **「云端定价默认规则（只读）」** 卡片及实时覆盖徽标；编辑表单内「高级：自定义峰时倍率」默认折叠退避，仅用户主动展开、规则已配倍率或选中无官方峰槽的平价模型时显现。
   - 保存走 `savePeakRules` 串行写队列（清空且无继承层时自动 `unset('peakRules')`），并广播 `peakRulesChanged()` 驱动看板、趋势图、药丸与主动提醒即时刷新。

## Alternatives considered

- **在 `<dataDir>` 下新建独立 `peak-rules.json` 与专属 REST CRUD 路由** —— 否决。会引入文件队列锁、损坏降级 UI、409 乐观锁及 `migrate.ts` 目录迁移逐字节校验等重型基础设施，且割裂了与 `providerCostMultipliers` / `budget` / `alerts` 同一类别的计费偏好配置体系；内置云端节假日日历兜底后，个人自定义规则体量轻量，`.volatile()` 配置最简洁一致。
- **窗口配置同时支持「定义高峰」与「定义低谷」双向切换** —— 否决。底层 `DailySlot` 始终以高峰槽建模，双向模式会增加区间补集与跨午夜的心智负担和校验复杂度；限定只定义高峰时段、其余自动低谷，与既有定价表和预览条语义完全一致。
- **在客户端仅凭 `WholeStatsPayload.pricing` 按模型自行推导全量趋势图峰谷背景带** —— 否决。`pricing` 字典无渠道维度，无法表达同模型在不同渠道上的差异化峰谷覆盖；改由服务端下发按当前筛选条件解析好的 `activePeakSlots`（老宿主缺省时保留前端回退）可保证图表与计价 100% 一致。

## Consequences

- **代价**：后端计费与报表链路需透传 `peakRules` 与 `provider` 参数，并在修改启用规则时因 `pricingFingerprint` 变更触发一次历史 rollup 重建；规则数量设上限 `64` 以约束配置体积与匹配开销。
- **收益**：用户无需改写账本即可按「来源 + 模型」灵活定制高峰时段、UTC 偏移、星期、低谷日期与可选峰时倍率，并直观对照云端只读默认区间；计价汇总、趋势图配色与背景带、输入栏倒计时和主动切档提醒共享同一套确定性解析引擎，由 [tests/peak-rules.spec.ts](../../../tests/peak-rules.spec.ts) 与 [tests/peak-rules-dialog.client.spec.tsx](../../../tests/peak-rules-dialog.client.spec.tsx) 全链路守卫。
