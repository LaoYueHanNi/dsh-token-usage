# DR: 自定义中转站余额端点（声明式 JSON 点路径）

Status: implemented

## Problem

`token-usage-quota` 子组件只内置 9 家供应商适配器与 Magpie 网关探测。未内置的第三方供应商与私有中转站（NewAPI / OneAPI / 自建聚合网关）只能落入 `unsupported`，配额按钮直接隐藏——用户明明有一个可查询余额的接口，却无法接入。为每家中转站写一个内置适配器既追不上长尾，又会让每个新供应商都变成一次发版。

用户能提供的只有「哪个路由 / 哪个 baseUrl 前缀」「哪个 GET 端点」「响应里哪个字段是余额」这类纯数据描述。让这类配置直接驱动一次带 API Key 的出站请求，意味着配置同时掌握了代码执行面与网络面：任意表达式求值、任意跨域 URL、跟随 302 重定向、无上限响应体，都可能被一份配置文件利用来读取密钥、探测内网或打爆内存。

## Decision

在 `token-usage-quota` 配置下新增声明式 `customEndpoints` 数组，纯配置接入自定义余额接口，并把这条通路的能力钉死在数据描述范围内：

- **配置结构**：每条规则由可选 `id`（构成 `custom:<id>` 适配器标识，缺省按声明序号派生并保证唯一）、必填 `label`（面板标题与诊断标签）、可选 `windowLabel`（窗口列标题）、`provider` 与 `baseUrlPrefix`（至少填一个，两者同时填写时须同时满足）、`endpoint`（相对 provider `baseUrl` 的路径或同源绝对 URL）、可选 `method`（仅 `'GET'`）、可选 `headers` 模板、`usesApiKey`（默认 `true`）、`overrideBuiltin`（默认 `false`）与 `extract`（`balancePath` / `totalPath` / `usedPath` / `unit` / `scale` / `divisor`）组成。
- **优先级**：`overrideBuiltin: true` 的自定义规则先于内置 9 家，`false`（默认）的排在内置之后、Magpie 探测之前——默认规则永远抢不走内置供应商的配额；同一层内按声明顺序 first-match-wins。命中自定义规则即不再触发 `/v1` 网关探测。
- **取值只走白名单静态点路径**：新增 `src/quota/json-path.ts`，仅接受「自有属性名 + 非负十进制数组下标」的固定序列（`data.total_available`、`balances[0].amount`、`matrix[0][1].amount`、`[0].val`），属性名字符集为 `[A-Za-z_$][A-Za-z0-9_$-]*`，下标禁止负数、小数、空白、前导加号与前导零，总长 ≤ 256 字符、段数 ≤ 16。通配符、过滤器、函数调用、引号、`$` 根表达式、反斜杠与分号一律拒绝；`__proto__` / `prototype` / `constructor` 三个原型链关键字在解析期直接拒绝；运行时只读自有属性（`hasOwnProperty`）且拒绝把属性名查到数组上，读不到即 `undefined`。实现是手写扫描器，不引入 `eval`、`new Function` 或任何表达式求值依赖。
- **同源与协议红线**：请求目标由 provider 的 `baseUrl` 解析得到（以 `/` 开头按源站根解析，否则按 baseUrl 的目录解析），发请求前二次校验「无内嵌 `user:pass@`」「`https:` 或回环 `http://localhost` / `127.0.0.1` / `[::1]`」「`targetUrl.origin === baseUrl.origin`」；公网 `http:` 的 baseUrl、跨域名 / 跨端口 / 跨协议的目标一律在发起 `fetch` 前以 `network` 错误拒绝。配置期另外拒绝协议相对 URL（`//host/x`）与含反斜杠的 `endpoint`（WHATWG 解析把 `\` 当 `/`，`/\evil.com` 会变成跨源主机 `https://evil.com/`），并在同时配置 `baseUrlPrefix` 时直接断言绝对 `endpoint` 与其同源；运行期解析 URL 全程 `try/catch`，解析失败统一抛 `network`，不外泄原始 `TypeError`。
- **防 302 凭据窃取**：`fetchJson` 新增可选 `FetchJsonOptions`，自定义端点强制传 `redirect: 'error'`；即便传输层或测试替身忽略该策略并返回 3xx，读取前也会取消响应体并抛 `network`（`redirect blocked`），绝不跟随、绝不回显请求细节。抛错路径按**错误原因链**区分「被阻断的重定向」与普通传输故障：undici 对两者抛出同一个外层 `TypeError: fetch failed`，只有 `cause` 能区分（`unexpected redirect` vs `ECONNREFUSED` / DNS / TLS / abort），因此逐层读取 `name` / `code` / `message`（深度上限 5）判定重定向，其余失败保留原因为 `network`，并把 `ctx.apiKey` 在每一跳消息里替换为 `[redacted]`。
- **防超大响应**：`maxBytes` 上限 256 KiB，先看 `Content-Length`，再按流式分块累计字节数，超限立即 `reader.cancel()` 并抛 `parse`；单次查询超时 10 秒。原有 9 家内置适配器不传该参数，行为完全不变。
- **凭据与脱敏**：仅支持 `{{apiKey}}` 占位符（其它 `{{...}}` 在配置期报错），渲染时用**替换函数**而非替换字符串，避免密钥含 `$&` / `$$` 等 ECMA-262 替换模式时被篡改；未声明 `authorization` 头时自动补 `Bearer <apiKey>`；`usesApiKey: false` 的规则既不要求凭据也不发送默认 `Authorization`，且**直接禁止声明 `authorization` / `x-api-key`**（这类规则里凭据头唯一可能的取值就是明文密钥）。声明了凭据头却写明文凭证、禁用凭据却仍用占位符、仅大小写不同的重复头键（如 `Authorization` + `authorization`，HTTP 头名大小写不敏感，线上会静默合并）、CRLF 头注入、覆写 `host` / `content-length` / `transfer-encoding` / `connection` / `proxy-authorization` 等受保护头，全部在配置加载期报错。任何失败消息只含配置路径或字段名，绝不拼入密钥或渲染后的头值。
- **Fail-Loud 校验**：`validateQuotaConfig` / `validateCustomQuotaEndpoints` 在插件加载期逐条校验（顶层键与条目键白名单、`id` 格式与去重、`label` / `windowLabel` 非空与长度、至少一个匹配字段、`method` 严格 `'GET'`、`extract` 完整性、`scale` / `divisor` 有限正数、点路径语法、URL 与头模板红线），任何不合规都抛出带 `customEndpoints[0].extract.balancePath` 这类上下文路径的 `Error`，禁止静默跳过。
- **展示名与前端**：`QuotaAdapter` 新增可选 `preferredDisplayName`，自定义适配器用它把 `label` 直接作为面板标题；`QuotaButton` 让 `tier === 'balance'` 且带 `window.name` 的窗口优先显示 `window.name`（内置 balance 适配器均不设置 `name`，零行为回归）。

## Alternatives considered

- **完整 JSONPath 或 JS 表达式引擎**（`jsonpath-plus`、`new Function` 求值）——能让用户写过滤器和计算，能力最强；但把配置文件变成代码执行面，带来任意代码执行、ReDoS 与依赖膨胀，一旦配置来源不可信（共享 profile、他人分享的 `cordis.yml`）即为远程代码执行。白名单静态点路径覆盖了「从 JSON 里取一个数字」这一实际需求，输在表达力，赢在可审计。
- **允许任意跨域绝对 URL 或跟随 302 重定向**——配置更自由（可直接写第三方余额接口），但等于把带 Bearer 凭据的请求目标完全交给配置文件：SSRF 可探测内网与云元数据，302 可把 `Authorization` 头重放到攻击者主机。同源 + `redirect: 'error'` 牺牲了「额度接口与推理接口不同域」的场景（此时应改用该厂商的内置适配器或 Magpie 探测）。
- **在配置里直接填写明文自定义 API Key**——无需理解凭据链，配置自包含；但明文密钥落盘进 `cordis.yml` 与版本库，违背 DSH `credentials` 统一凭据边界，也无法随环境变量轮换。只允许 `{{apiKey}}` 占位符后，密钥始终留在凭据服务里，配置本身不含机密。
- **把每个中转站都写成内置适配器**——安全边界与现有 9 家一致、代码可测；但长尾供应商追不完，每个新站都要发版，且私有网关的字段布局对维护者不可见。声明式规则把这类知识交还给用户，同时用配置期校验守住边界。

## Consequences

- **所得**：未内置的第三方供应商与私有中转站可用纯 JSON/YAML 配置接入余额查询，默认不干扰内置 9 家，`overrideBuiltin` 提供显式覆盖；配置永远只是数据描述——无代码执行、无跨源请求、无重定向跟随、无超大响应、无明文密钥。全部红线都有单元测试与 Cordis 集成测试钉住（点路径白名单与原型链隔离、同源 / 协议 / 3xx / 256 KiB / 头模板 / 错误消息脱敏）。
- **代价**：能力被有意收窄——不支持跨域额度接口、不支持表达式换算（需用 `scale` / `divisor` 两个乘除因子表达）、不支持 POST 与自定义认证流；配置写错会在插件加载期直接失败（Fail-Loud），用户必须先修好配置才能启动该子组件；`QuotaButton` 的 balance 列标题逻辑多了一条对 `window.name` 的判断。
