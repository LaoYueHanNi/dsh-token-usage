# DR: 自定义中转站余额端点暂存于功能分支，是否启用待定

Status: proposed

## Problem

`token-usage-quota` 子组件只内置 9 家供应商适配器与 Magpie 网关探测，未内置的第三方供应商与私有中转站（NewAPI / OneAPI / 自建聚合网关）只能落入 `unsupported`，配额按钮直接隐藏。按供应商逐个补内置适配器追不上长尾，于是做了一版"纯配置声明式接入余额端点"的实现。

实现完成后评估实际价值：这条通路只适用于"与推理 `baseUrl` 同源、用同一个推理密钥即可 GET、返回 JSON 且余额位于固定路径"的接口。数字位置不固定的数组、需要多字段相加、需要两个接口拼数（如 OneAPI 的 subscription + usage）、需要独立管理令牌（如 NewAPI 的 `/api/user/self` 要 Access Token + `New-Api-User` 头）、非 USD/CNY 计价等场景都接不进来；真正能受益的主要就是 NewAPI 与 OneAPI 两类开源中转站。投入（约 600 行适配器 + 近 900 行单测）与可预期的使用人数不成比例，因此不随主线发布。

## Proposal

完整实现保留在远端分支 `feature/custom-quota-endpoints`（提交 `8f4e15f`，基于 `b98a352`），主线不包含任何相关代码、配置 schema 或文档。分支内容概要：

- `token-usage-quota` 配置新增 `customEndpoints` 数组：每条规则按 `provider` / `baseUrlPrefix` 匹配路由，请求一个 GET 端点，用白名单静态 JSON 点路径（`data.total_available`、`balances[0].amount`）取 `balancePath` / `totalPath` / `usedPath`，`unit` 限 `USD` / `CNY`，`scale` / `divisor` 做线性换算。
- 优先级：默认排在内置 9 家之后、Magpie 探测之前；`overrideBuiltin: true` 才先于内置。
- 安全红线：取值不经任何表达式求值且拒绝原型链关键字；请求目标必须与该 provider 的 `baseUrl` 同源，仅 `https:` 或回环 `http:`；`redirect: 'error'` 并二次拦截 3xx；响应体 256 KiB 上限、10 秒超时；密钥只经 `{{apiKey}}` 占位符注入且不进入任何报错信息；配置错误在加载期 fail-loud。
- 分支内带决策记录 `docs/decisions/implemented/2026-12-05-custom-quota-endpoints.md`，记载完整设计理由与被否决的替代方案。

是否启用以后视需求再定；启用即把该分支变基到当时的主线后合入。

## Alternatives considered

- **直接随主线发布** —— 功能本身完整、测试齐全，但适用面窄、使用门槛高（用户要自己找接口、写路径、算换算系数），而且一条规则写错会让整个配额子组件加载失败、连内置 9 家的余额一起消失。在没有明确需求前发布，等于给主线增加一块长期维护面。
- **只为 NewAPI / OneAPI 写通用内置适配器**（NewAPI 用 `/api/usage/token`，OneAPI 用 `/v1/dashboard/billing/subscription`，都接受推理密钥） —— 覆盖了声明式方案的主要受益人群且零配置，但需要识别站点类型（两者都是 OpenAI 兼容 `/v1`，无可靠指纹）；待定，可作为启用前的另一条路线评估。
- **直接删除实现** —— 省去分支维护，但丢掉了已完成并验证过的安全设计；保留分支的成本只是将来合入时的一次变基。

## Acceptance criteria

- 出现明确的用户需求（Issue 或反馈）指向未内置的中转站余额查询，再决定启用声明式方案或改走内置适配器路线。
- 若启用声明式方案：先修正分支文档里 NewAPI 示例（`/api/user/self` 需要独立 Access Token，推理密钥调不通，应改为 `/api/usage/token` + `data.total_available` / `data.total_used`，并更正"单位是分"的错误注释），在 README 的供应商配额与配置章节补上入口，再变基合入。
- 合入时删除本记录，以分支内的 `implemented` 记录为准。
- 若最终决定不做，本记录转入 `rejected/` 并写明理由，同时删除远端分支。

## Risks

- 分支会随主线配额模块（`src/quota/http.ts`、`registry.ts`、`quota-service.ts`、`plugin.ts`）演进而漂移，搁置越久变基冲突越多。
- 主线用户仍然无法为未内置的中转站查看余额，配额按钮在这些供应商下继续隐藏。
