Every provider-billed call is recorded as it happens — tokens, cost, model, session — and you can read it back from the sidebar's **Token Usage** entry, from **Settings → Token Usage**, or from the **Usage** tab inside a conversation.

## What you can do

- **Read the totals**: the dashboard shows summary cards with cost, a trend chart (hourly for a single day, daily for wider ranges; hover a point for its total), and a five-tab detail block — **projects / models / sessions / providers / runtime overhead**. The date range and model filters are shared, with `1d` / `7d` / `30d` shortcuts; the request card carries **failed** and **overhead** pills.
- **Cut the usage your way**: rows sort by total tokens or cost (sessions also by last activity), project rows aggregate every matching root session, the runtime-overhead tab breaks auxiliary system calls (title generation, automatic review, timeline reports, reasoning translation) down by kind and lists a collapsible web-tools row (web search / web fetch calls) separately, and the by-provider tab lists each provider route key with cache hit rate and billed cost — each entry remembering its own sort choice.
- **Follow one conversation**: the conversation pane's **Usage** tab adds the current session's cards, four-bucket token strip, trend chart and per-model table; switch **Session / With subagents** to include child sessions, drill into each one and back, and hover the failure pill for a per-class breakdown. The subagent table knows each subagent's **semantic name** (such as `researcher` or the auto-assigned `agent-1`, placed in the hover alongside the session id and lifecycle mode so each row stays a clean delegation label, falling back to title, name, or session id when absent); a **Team mode** badge sits beside the block heading when the root session has agent-team collaboration enabled, and an **external subagent** — run elsewhere, with no local session — is a dimmed row that states it is not counted in the local ledger. **Latest request** and **Live requests** also show waiting, streaming, failed and cancelled requests while they run, one row per provider attempt.
- **Know what it costs**: cost is computed per request from per-model rates; click a priced model name for its full price table, or Ctrl+click it to filter the dashboard to that model. The **Pricing table** entry at the end of the filter row opens every model in the cloud feed, and **Model alias associations** beside its title manages the local alias→model links.
- **Watch provider quota (independently toggleable)**: the button left of the model chip in the input bar shows the selected provider's remaining quota — plan windows, account balance or remaining credits, and every upstream account behind a Magpie gateway. This capability lives in the standalone **Quota & balance lookup (`token-usage-quota`)** sub-component: only it reads provider API keys and calls official usage endpoints, while the main component never touches keys (it only syncs the public pricing mirror on startup). Switch off `token-usage-quota` under **Components** on the plugin detail page at any time to stop all key reads and quota requests. Private relays and aggregators that ship no built-in adapter can be wired in with pure configuration — see **Custom relay balance endpoints** below.
- **Make it fit**: the **configuration card** on the host's **Plugins** page sets the data directory (a saved absolute path migrates history immediately), the **Pricing region** dropdown (Gitee / GitHub mirror, which also picks ¥ or $), **Pin to sidebar** (which moves the entry out of the **More** menu into a resident sidebar row), **Show Token Usage in Settings** (on by default; turn off to hide the **Settings → Token Usage** section), and **Context checkup (Beta, off by default)** (enable to activate single-session context health diagnostics, compaction ROI / page-fault audits in the Usage tab, and the global Context Checkup view on the main dashboard while keeping the Settings page purely billing-focused).

## Custom relay balance endpoints

Third-party providers and private relays (NewAPI / OneAPI / self-hosted aggregators) that ship no built-in adapter can be wired in declaratively through `customEndpoints` on the `token-usage-quota` component — you only describe which route to match, which GET endpoint to call and which response field holds the balance. No code is involved.

```yaml
- id: token-usage-quota
  name: '@laoyuehanni/dsh-token-usage/quota'
  config:
    customEndpoints:
      # NewAPI / OneAPI relay: quota is counted in units, divide by 500000 for USD
      - id: newapi
        label: My Relay
        windowLabel: API credits
        provider: my-relay
        baseUrlPrefix: https://relay.example.com/v1
        endpoint: /api/user/self
        extract:
          balancePath: data.quota
          usedPath: data.used_quota
          unit: USD
          divisor: 500000

      # A balance-only, publicly readable gateway running on this machine
      - label: Local gateway
        provider: local-gw
        baseUrlPrefix: http://127.0.0.1:8080/v1
        endpoint: /status/balance
        usesApiKey: false
        extract:
          balancePath: balance
          unit: CNY
```

Field reference:

- `provider` / `baseUrlPrefix`: at least one is required; when both are set, both must hold. `baseUrlPrefix` matches on origin plus a path-segment boundary (`/v1` matches `/v1` and `/v1/chat`, never `/v10` and never another host).
- `endpoint`: a path relative to the provider's `baseUrl` (a leading `/` resolves against the origin, otherwise against the base URL's directory), or an absolute URL that is same-origin with it. No backslashes — a spelling like `/\evil.com` would be parsed into another host.
- `extract`: `balancePath` (remaining), `totalPath` (total) and `usedPath` (used) in any valid combination — `balancePath` alone shows the amount, while adding `totalPath` / `usedPath` also fills the spend-progress total; `unit` is required (`USD` or `CNY`); `scale` (multiplier) and `divisor` convert units.
- `headers`: optional static header templates carrying only the `{{apiKey}}` placeholder; without an `authorization` header a `Bearer <key>` is added automatically. A rule with `usesApiKey: false` neither requires a key nor sends the default `Authorization`, and must not declare an `authorization` / `x-api-key` header at all. Header names are case-insensitive, so never write two spellings of one name (such as `Authorization` and `authorization`).
- `overrideBuiltin`: `false` by default, so custom rules resolve after the nine built-ins (they never steal a built-in vendor); set `true` to override them explicitly. Several rules in the same layer resolve first-match-wins in declaration order.

Safety constraints (any violation fails the plugin load loudly instead of being silently skipped):

- Figures are read through whitelisted static dot paths — property names plus non-negative array indexes (`data.total_available`, `balances[0].amount`). No wildcards, filters, functions or any expression syntax; `__proto__` / `prototype` / `constructor` are refused and only own properties are read.
- Only `GET` is issued, the target must be same-origin with that provider's `baseUrl`, only `https:` or a loopback `http://localhost` / `127.0.0.1` / `[::1]` is allowed, an embedded `user:pass@` is refused, and so is a protocol-relative `//host/x`.
- Redirects are never followed: any 3xx answer is blocked, so the key can never be replayed against another site.
- One response is capped at 256 KiB with a 10 s deadline; an oversized body is aborted mid-read.
- The key only ever enters through the `{{apiKey}}` placeholder and never appears in an error message (an ordinary network failure keeps its own reason, with the key replaced by `[redacted]`); a literal credential written into an `authorization` / `x-api-key` header is refused.

## Some limits

- An unpriced model is billed at ¥0 and flagged; pricing comes only from the cloud mirror synced at startup, so a hand-edited `pricing.json` is no longer read. Costs are reselected from history when rates or rules change.
- History from before installation is backfilled on the first startup (idempotent); unreadable session logs are skipped and counted. Auxiliary calls cannot be backfilled — the host keeps no usage record of them, so recording starts with the first request after upgrading. Web-tool (`web_search` / `web_fetch`) call records can be backfilled from session logs (`tool/call` + `tool/result` are persisted; an existing data directory needs one manual full sync from the settings page), while tokens are counted only when the host reports that turn's usage.
- Usage with no route key is never folded into a named provider: it stays a single dimmed **Missing provider** row (deleted session logs, history older than the route-key field, and runtime overhead such as title generation carry none).
- A subagent's semantic name, delegation label, external children and **Team mode** all come from the session logs (written since DSH 0.2.2): subagents created before then have no semantic name or mode in the hover. An existing data directory needs one manual full sync from the settings page before existing subagents carry this identity.
- Saving a new data directory is refused while a conversation is running — wait for it to end. Removing the plugin leaves the data files under `~/.dsh/token-usage/`; delete them yourself if you no longer need them.
- Unsupported providers hide the quota button (Volcengine, ZenMux, Zhipu Team plan, Claude / Codex / Gemini / Grok subscriptions, GitHub Copilot); when such a provider exposes a balance endpoint, wire it in with configuration under **Custom relay balance endpoints**.
