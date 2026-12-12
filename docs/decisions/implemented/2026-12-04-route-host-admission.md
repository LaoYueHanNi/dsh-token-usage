# DR: 自有 HTTP 路由接入 DSH 宿主准入（connection.admit）

Status: implemented

## Problem

插件的 8 条 `/token-usage/*` 路由全部通过 `webServer.register` 注册（[index.ts](../../../src/index.ts) 7 条、[quota/plugin.ts](../../../src/quota/plugin.ts) 1 条），在 DSH 0.2.2 上没有任何宿主级访问检查：webserver 包自述"无服务端认证与来源策略"，路由所有者必须自己向宿主的 `connection` 服务询问。

此前唯一的防护是 `sec-fetch-site` 同源判断（[stats-route.ts](../../../src/stats-route.ts) 的 `isSameOriginFetch`）。浏览器发起的跨站请求确实会被 403 拒绝，但**请求头缺失即放行**：curl、脚本、本机任意进程，以及把 webServer 绑定到非回环地址时的整个局域网都不带这个头，于是可以读取全部会话用量与费用、供应商配额与余额，并能 POST 触发全量扫描与外网定价同步、DELETE 改写定价关联，全程没有身份认证。

插件市场 awesome-dsh-plugin 因此在条目描述里加了"HTTP 路由没有 DSH 访问检查"的安全提示，并说明接入 `connection.requestRejection` / `connection.admit` / `connection.fetch.register`，或把 `engines.dsh` 限定为 `>=0.2.3` 之后，再发 PR 移除该提示。

## Decision

1. **路由只在 `webServer` 与 `connection` 同时就绪的 fiber 上注册**（[index.ts](../../../src/index.ts)、[quota/plugin.ts](../../../src/quota/plugin.ts) 均改为 `ctx.inject(['webServer', 'connection'], …)`，与官方 `dsh-host-open-in-app` 一致）。0.2.2 上 `client-connection` 的 `apply` 是 async（`await BrowserAuth.create(...)` 之后才构造服务），只 inject `webServer` 会让路由在宿主准入尚不可用的窗口里裸奔；0.2.3 将 `BrowserAuth.create` 迁至异步插件 `host-authentication-token`，在此插件完成注册前 `connection.admit` 也会因无 provider 而返回 401。双 inject 下无 `connection` 时请求拿到 404，`connection` 卸载时路由随 fiber 一起注销。`connectionAdmissionOf(webCtx)` 因此在 effect 之外调用一次，不再嵌套注册 inject。
2. **新增 [route-admission.ts](../../../src/route-admission.ts)。**
   - `connectionAdmissionOf(ctx)` 读取已 inject 的 `connection` 服务，把 `connection.admit(request)` 的裁决适配成"拒绝状态码或 `undefined`"的每请求判定 `RouteAdmission`；读不到服务或服务缺少 `admit` 方法时一律 fail closed 返回 503（不许退回较弱的同源判断）。
   - 选 `admit` 而不是 `requestRejection`：`admit` 在 0.2.2 与 0.2.3 都在，`requestRejection` 已被 0.2.3 删除。调用时透传 `{ headers, method, url, socket }`，0.2.2 仅读 `headers` 向后兼容，0.2.3 完整满足 `ConnectionTrustRequest`。
   - **DSH 0.3.0-rc.1+（Cordis 4.2 + `connection.authentication` 子服务）适配**：`0.3.0-rc.1` 将 `connection.authentication` 拆为关联子服务，未注入该子服务的调用方直接调 `connection.admit(request)` 会被 Cordis shadow proxy 重定向并抛错（被 `catch` 吞为 503）；同时不能把 `connection.authentication` 加进 `ctx.inject`，否则 0.2.1/0.2.2 老宿主因缺少该服务而永远无法挂载路由。因此 `RouteAdmission` 与 `routeRejection(req, admission?, peer?)` 升级为优先接收 `webServer` 在 `0.2.3+ / 0.3.0-rc.1+` 下已通过 `auth: 'required'` 认证后传入的 `handler` 第 3 参数 `peer`——`peer !== undefined` 时直接按同一 `statusOf({ peer })` 规则校验 `signal.aborted` 与 `principal.kind === 'owner'`，不再重复调用 `connection.admit`；`peer === undefined`（0.2.2 及更早宿主）则保持原有 `connection.admit(req)` 回退路径。
   - 裁决严格判定：`rejection` 仅接受 `400–599` 的整数状态码；放行分支要求 `peer` 为对象、未中止（`signal.aborted === true` 返回 401）且 `principal.kind === 'owner'`（非 `owner` 主体返回 403，与官方 `connection.fetch` 及 `dsh-host-open-in-app` 的 owner-only 约束一致）；其余（空对象、`rejection: undefined`/越界或非整数、字符串状态、畸形 `peer`/`principal`、原始值、`admit` 抛错）一律 fail closed 返回 503。
3. **[stats-route.ts](../../../src/stats-route.ts) 新增 `routeRejection(req, admission?)`**：宿主准入优先，其后才是 `sec-fetch-site` 同源判断（第二道栅栏）。8 条路由的 handler 首行统一改为 `routeRejection`，并排在方法判断之前；各工厂通过 `RouteGuardOptions` / `PricingRouteOptions` / `StatsRouteOptions` 接收可选的 `admission`，缺省行为与改动前完全一致。拒绝响应统一 `cache-control: no-store`，文案按状态码区分（401 `unauthorized` / 503 `service unavailable` / 其余 `forbidden`，JSON 路由用对应的 `error` 码），与 connection 包自己的 `/api` 路由对齐。
4. **`engines.dsh` 保持 `>=0.2.1-rc.3` 不变**，0.2.2 宿主继续受支持。
5. **新增 [tests/route-admission.spec.ts](../../../tests/route-admission.spec.ts)**：适配层（无服务 / 无 `admit` / 字段透传 / owner 放行 / 已中止 peer 401 / 非 owner 403 / 401·403·503 / 越界或非整数 rejection 与各类畸形裁决 / 每请求读取）、8 条路由在宿主拒绝时不触达下游且拒绝响应带 `no-store` 与对应文案、宿主放行时同源栅栏仍然生效，以及 `apply()` 级接线（覆盖 `quotaPlugin` 启用与禁用两条分支）：两个入口共 8 条路由全部注册、无 `connection` 时一条都不注册、宿主拒绝或非 owner 时 8 条全部被拒、`connection` 卸载后路由全部注销。`tests/helpers.ts` 提供共享的 `MockConnection`（默认返回真实 DSH 形态 `{ peer: { principal: { kind: 'owner' } } }`，支持实例级 `verdict` 覆盖）。

## Alternatives considered

- **只把 `engines.dsh` 抬到 `>=0.2.3`** —— 0.2.3 的 webServer 路由默认 `auth: 'required'`，宿主自动准入，一行就能满足市场提示；但 0.2.3 目前只有 alpha.3，且 DSH 插件管理器对未满足 `engines.dsh` 的安装在 pnpm 运行前就失败，等于放弃全部 0.2.2 稳定版用户。
- **改用 `connection.fetch.register` 把路由挂到 `/api` 下** —— 宿主已完成信任与认证、只有 owner Peer 可达，最彻底；但 URL 要整体迁移（客户端 8 处调用随之改动）、只支持 `GET`/`HEAD`/`POST`（定价关联的 `DELETE` 需要改写）、没有 `connection` 的组合仍要保留降级路径，改动面远大于本次。
- **用 `connection.requestRejection`** —— 官方 `dsh-host-open-in-app` 在 0.2.2 上的标准写法，但该成员在 0.2.3 已被删除，跨版本只有 `admit` 可用。
- **保留单 inject（只 `webServer`）+ "见过 connection 后卸载则 503"** —— 覆盖不了启动窗口（webServer 先就绪、`connection` 尚未挂载时路由已挂出），只能补上卸载侧；双 inject 从结构上消除整个窗口，代价是没有 `connection` 的组合不再有路由。
- **对无法识别的裁决退回同源判断** —— 宿主明明在裁决，却因为返回形状不熟而放行，等于把 fail closed 变成 fail open；改为一律 503。
- **维持现状，只靠 `sec-fetch-site`** —— 跨站浏览器请求确实被挡住，但任何无头客户端都能读写全部路由，市场提示也会一直挂着。

## Consequences

- 代价：行为变化——没有有效浏览器/API 凭据的请求现在被 401/403 拒绝（原先靠 curl 或脚本直接读 `/token-usage/*` 的用法失效）；准入无法裁决时 fail closed 返回 503；**没有 `connection` 服务的组合（headless、自定义宿主）不再注册任何 `/token-usage/*` 路由**（404，前端页面自然不出现）；0.2.3 上宿主已默认 `required`，本检查成为重复的第二道栅栏。
- 换来：8 条路由只在宿主能准入时挂出，启动窗口与卸载期间不再有裸奔路由；获得 DSH 宿主的 Host/Origin 与凭据准入，满足市场提示的移除条件；客户端路径不变，无需改动。
- 源码已核实与待实测：对照 DSH 0.2.2 / 0.2.3-alpha.3 源码，内置 `host-authentication-token` 与 `host-authentication-desktop` 的校验均为无副作用纯 header 检查，重复调用 `admit` 不会误拒；Web 与 Desktop 均基于 `web-app` bundle 同时提供 `webServer` 与 `connection`，Desktop 转发会剥离 `sec-fetch-site` 并附带宿主 cookie 发往 `127.0.0.1`。仍建议发版前在本机真实宿主上做一次端到端冒烟确认（浏览器带 cookie 应 200、curl 应 401）。
