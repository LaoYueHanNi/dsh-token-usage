# DR: 配额查询失败界面只展示友好主文案

Status: implemented

## Problem

配额查询失败时，`QuotaButton` 浮层与「订阅额度」总览的错误卡片会在中文主文案下方再渲染一条淡色次要行（`.errorDetail`），内容是归一化后的 `error.message` 原文，例如供应商返回的套餐/登录提示、`connect ECONNREFUSED 127.0.0.1:3425` 或 `Unexpected token < in JSON`。

这些底层响应与异常文本面向接入方排障，普通用户读不懂，还会把错误弹层撑高、弱化重试入口。主文案已经按 `QuotaErrorReason` 给出对应的本地化原因与处理建议，详情行多数是重复甚至相互矛盾的噪音。

## Decision

- `QuotaButton` 的错误浮层与 `GlobalQuotaPanel` 的失败卡片只展示 `errorText()` 映射的双语主文案与重试按钮，不渲染 `error.message`，也不渲染任何次要诊断行。
- 删除 `src/client/quota-format.ts` 的 `errorDetail()` 与 `DETAIL_REASONS` 名单、`QuotaButton` 的再导出，以及 `QuotaButton.module.css` / `GlobalQuotaPanel.module.css` 的 `.errorDetail` 样式。
- Wire 层的 `QuotaError.message`、`reason`、`httpStatus`、`providerCode`、`credentialEnv` 字段与后端归因逻辑保持不变，仍用于日志、接口调试与按 `reason` 选择主文案；变化只发生在浏览器端的失败态渲染。
- 老 Host 没有 `reason` 时继续按 `kind` 回退到友好文案。

## Alternatives considered

- **保留次要行但改成悬停 title**：仍然会在用户指针经过或聚焦时露出未翻译的供应商/运行时异常文本，且要维护两种展示路径，放弃。
- **把 `error.message` 拼进主文案**：会把英文技术串带进已经本地化的句子，弹层换行和宽度也会失控（原截图的长文本即如此），放弃。
- **完全删除 Wire 上的 `message` 等诊断字段**：会破坏既有 `QuotaError` 协议与后端/日志排障能力，旧客户端兼容性也受影响；只改前端展示即可满足需求，放弃。
- **保留专门入口（如「复制诊断信息」）**：本次诉求是让失败态足够克制；没有实际排障入口的需求与设计，暂不引入。未来若需要应显式设计，而不是恢复详情行。

## Consequences

- 代价：界面内不再出现底层响应，用户向维护者反馈时可提供的信息主要是主文案与供应商名；维护者需要查看日志或直接请求接口定位具体上游错误。
- 换来：失败态只包含可操作的中文指引与重试，两处配额界面一致，避免把英文技术细节直接抛给用户。
