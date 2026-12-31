<div align="center">

<img src="./icon.svg" width="64" height="64" alt="dsh-token-usage icon" />

# dsh-token-usage

**Token usage analytics, DeepSeek peak/off-peak billing, model performance, context health & multi-provider quota monitor for [DeepSeek Harness (dsh)][dsh].**

<p>
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="awesome · DSH plugin" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/v/%40laoyuehanni%2Fdsh-token-usage?color=cb3837" alt="npm version" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/dm/%40laoyuehanni%2Fdsh-token-usage?color=0ea5e9" alt="npm downloads" height="20" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.4-6366f1" alt="dsh >= 0.3.0-rc.4" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/dsh-token-usage" alt="MIT License" height="20" /></a>
</p>

[简体中文](./README.zh.md) · **English**

[Install](#install) · [Features](#features) · [Provider Quota](#provider-quota--subscriptions-overview) · [Peak Pricing](#5-deepseek-peak--off-peak-pricing--cost-accounting) · [Configuration](#configuration) · [Development](#development)

</div>

<p align="center">
  <img src="docs/images/hero.jpg" alt="dsh-token-usage — Token Analytics, Peak Billing, Context Health & Quota Monitor for DeepSeek Harness" width="100%" />
</p>

---

## Highlights

| Capability | What you get |
| --- | --- |
| **DeepSeek Peak & Holiday Billing** | Beijing-time (UTC+8) billing for DeepSeek V4 weekday peak windows and all-day off-peak weekends & statutory holidays, with off-peak savings and live composer countdowns. |
| **Dashboard & Settings Views** | Full-width dashboard + Settings page across 5 dimensions, with a 4-bucket stacked trend chart, Activity habits card, 6-view CSV export, and 390px narrow-viewport support. |
| **Bill Share Image & Year in Review** | Export single-template 2× PNG range bill cards (token-first, Top 5 models, hide spend & anonymize project switches), plus a seasonal 4-card Year in Review. |
| **Budgets, Exclusion & Multipliers** | Daily/monthly global & per-provider caps (CNY / USD) with optional hard block, one-click flat-rate exclusion, and custom provider billing multipliers. |
| **Proactive Alerts** | Lightweight reminders before peak switches, on budget crossings, and on cache-hit collapses, with per-cycle dedupe, Mute today, and cross-tab sync. |
| **Session Usage & Rightbar Docking** | Dedicated **Usage** tab per conversation with right-sidebar docking, live request pool (quick status filters), streaming speed estimates, and subagent drill-down. |
| **Context Health (Beta)** | Opt-in sub-component: 5-bucket context composition, stale tool & MCP re-read rankings, optional request image compression, compaction break-even, and active compaction. |
| **Cloud Pricing & Model Speed** | Auto-synced [model-price-table](https://github.com/LaoYueHanNi/model-price-table) rates with local alias mapping, plus switchable total/decode streaming output speed (tok/s), TTFT, and latency rankings. |
| **Multi-Provider Quota Monitor** | Live quota & balance popover and Subscriptions overview for 19 providers including Zhipu GLM, Kimi, MiniMax, Xiaomi MiMo, StepFun, OpenCode Go, DeepSeek, SiliconFlow, OpenRouter, Sub2API, New API, and Magpie. |
| **Read-Only Agent Query Tool** | Hot-toggleable `token_usage_stats` tool (off by default, zero extra schema overhead) for in-chat usage, cost, and budget queries. |

---

## Install

Requires **dsh `0.3.0-rc.4`** or newer (compatible with 0.3.x and 0.4.x pre-release/stable hosts).

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

> [!TIP]
> `add` wires the plugin into the profile automatically and backfills existing session history on first startup.

```sh
# Update
dsh plugin --profile web update @laoyuehanni/dsh-token-usage

# Remove (keeps history under $DSH_HOME/token-usage/)
dsh plugin --profile web remove @laoyuehanni/dsh-token-usage
```

<details>
<summary>Alpha preview channel & legacy <code>github:</code> upgrade</summary>

**Alpha preview channel** (restart DSH after switching):

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@alpha
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@latest
```

**Upgrading from legacy `github:` (≤ 0.3.7, package `dsh-token-usage`)**: remove the old package name first, then install from npm (existing data is preserved).

```sh
dsh plugin --profile web remove dsh-token-usage
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

</details>

---

## Features

### 1. Full-Width Dashboard & Web Settings Page

- **Five dimensions & Activity habits**: sidebar **Usage Analytics** and **Settings → Token Usage** share date, project, model, and **provider** filters plus `1d`/`7d`/`30d` presets (provider rows also toggle the filter in one click) across Projects, Models, Sessions, Providers, and Runtime overhead (**Ctrl+click** a session to open it). Long Session/Model/Project lists (≥ 6 items) show an inline zero-request quick search box. The dashboard adds an **Activity habits** card (global streak, peak hours, 24h distribution, top model, and subagent share).
- **Interactive stacked trend chart**: toggle **Tokens | Cost** and **Interval | Cumulative**, click/double-click legend buckets to filter, click any day bar to drill into its 24h breakdown, and inspect peak/off-peak dual-color cost stacks.
- **Budgets, discounts, alerts & export**: configure daily/monthly CNY & USD global and per-provider budgets with optional hard-block (historical caps exceeding a lower global limit auto-expand with one-click truncation; `BudgetBar` collapses beyond 3 providers into `+N` and the composer pill tracks the selected provider); exclude flat-rate providers or set custom billing multipliers (`0.3×`/`0.5×`/`0.8×`/`1×` presets and `0.001–100`); enable proactive alerts for peak switches, budget thresholds, and cache-hit collapses (test reminder, view/unmute today, cross-tab dedupe sync); open **Export ▾** for range bill share images and 6 UTF-8 BOM CSV reports synced to the active provider filter.

<p align="center">
  <img src="docs/images/token-usage.png" alt="Token Usage dashboard with global budget bar, four-bucket stacked trend chart, CSV export menu, five billing boards, and the Activity habits card" width="100%" />
</p>

<p align="center">
  <img src="docs/images/settings-usage.png" alt="Token Usage settings page with global budget strip, four-bucket stacked trend chart, CSV export menu, and five billing tabs" width="100%" />
</p>

<details>
<summary>Details: Provider cost exclusion, custom multipliers, project grouping & runtime overhead</summary>

- **Provider cost exclusion & custom multipliers**: excluded routes zero out billed totals across dashboards, trends, budgets, request pool, CSV exports, and the Agent tool while keeping dimmed catalog reference prices; `providerCostMultipliers` (exclusion takes precedence) applies live per-provider discounts everywhere and shows multiplier badges with catalog original-price tooltips on provider rows. Raw JSONL logs stay untouched and reversible; usage without a route key stays in a dimmed **Missing provider** remainder row.
- **Project grouping**: aggregates all matching root sessions; folders sharing the same final path segment are grouped together.
- **Runtime overhead**: records main turns, compaction, auxiliary calls (auto review, title generation, summaries), and web tools (`web_search`, `web_fetch`); session-attributed auxiliary calls also count toward that session.

</details>

---

### 2. Session Usage Tab & Live Request Pool

Each conversation gains a **Usage** tab beside **Chat** and **Trajectory**:

- **Right-sidebar docking**: dock any session's Usage view to the right rail (native rightbar or `dsh-better-sidebar`) to track live tokens, cost, and requests while chatting, then expand back with filters intact.
- **Overview band, trends & streaming estimates**: pairs 6 KPI cards with an interactive 4-bucket **Token mix** filter; supports **Time | Order** axes, an embedded model band, and a **With aux** toggle; estimates streaming output tokens and tok/s live (`~` prefix) over a 3-second window before switching to exact provider figures on completion.
- **Subagent & side-conversation drill-down & live pool**: switch **Session / With subagents / With side chats** and drill into child or side sessions (with semantic subagent names, Team mode badges, and back navigation even for archived side conversations); track waiting, streaming, failed, and cancelled attempts with peak badges, low cache-hit diagnostics, and quick status filters (**All / Failed only / Low cache**).

<p align="center">
  <img src="docs/images/usage-tab.png" alt="Session Usage tab with slim overview band, interactive token-mix card, full-width trend chart, live request pool, and 5-bucket context composition & two-column breakdown card" width="100%" />
</p>

---

### 3. Context Health Checkup (Beta)

Enable **Context checkup (Beta)** in the plugin settings card to unlock single-session and global diagnostics (off by default, applies immediately):

- **5-bucket composition & trigger formula**: breaks context into System prompt, Tool definitions, Chat & injected, Reasoning, and Tool results with an expandable two-column breakdown and metadata popovers; click **Auto-compaction line** to inspect `T = ⌊min(W·R, W−O−H)⌋` with live parameter values.
- **Global checkup, re-read rankings & active compaction**: adds a **Context Checkup** tab to the dashboard summarizing health distribution, cumulative extra overhead (stale re-reads, cache misses, retries), abnormal session review, **tool & MCP re-read rankings** (global and per-session attribution, click-for-details popovers that auto-close on scroll), and opt-in active compaction interactions.
- **Request image compression & savings view (opt-in)**: with `imageCompression` enabled, downscales and re-encodes model-bound images using presets (`compact` / `balanced` / `quality`) or custom thresholds without modifying original UI previews; visualizes first-time vs cached reuse, user vs tool source shares, and per-session compression anchors; each detail row has a **Compare** entry for a side-by-side or slider before/after comparison, with an in-viewport enlarged mode for using the whole page. See the [image compression vs. vision accuracy benchmark report](./docs/testing/2027-01-01-image-compression-vision-impact.md) for measured trade-offs and preset guidance.

<p align="center">
  <img src="docs/images/global-context-health.png" alt="Global context checkup view with health distribution, extra overhead, abnormal sessions review, and session-grouped active compaction interactions" width="100%" />
</p>

<details>
<summary>Details: Diagnostic axes, privacy & historical scan</summary>

- **Three axes**: prefix-cache stability (excluding first turns, post-compaction/model-switch turns, and 5-minute idle expiry), stale tool-output drag (past a 3-user-turn grace period, priced at cache-read baseline), and capacity/compaction break-even audit.
- **Privacy-first**: never stores or displays tool output bodies or system prompt text — only redacted summaries and metadata.
- **Historical scan**: backfill existing sessions anytime via **Start scan** in the plugin settings card.

</details>

---

### 4. Model Performance View

Switch any model table to **output speed (tok/s)**, **time to first token (TTFT)**, and **request latency**. The performance view's toggle offers two speed metrics: **Total speed** (default; streaming samples' total output tokens ÷ total elapsed time, including the first-token wait and generation, closer to perceived latency) and **Decode speed** (post-first-token generation span only). The ranking, bar scale and headline figures follow the selected metric, and the `?` hover explains both. Only timed streaming samples are counted; models with fewer than 5 streaming samples are flagged instead of ranked. When one model is served by multiple providers, its aggregate row expands into indented per-provider subrows with each route's own speed (in the selected metric), TTFT and latency; single-provider models stay a single compact row.

---

### 5. DeepSeek Peak / Off-Peak Pricing & Cost Accounting

Every request is priced at its own timestamp with full **DeepSeek V4 weekday peak & holiday off-peak** support:

- **Beijing time & holiday calendar**: evaluates weekday peak windows (`09:00–12:00`, `14:00–18:00` UTC+8) against the [model-price-table](https://github.com/LaoYueHanNi/model-price-table) holiday calendar — statutory holidays and weekends (including make-up workdays) bill off-peak all day.
- **End-to-end peak visibility & pre-send cache-loss warnings**: Cost card hover popovers show peak/off-peak splits and potential off-peak savings; trend charts overlay peak shading and dual-color cost bars; the composer pill shows live **Peak / Off-peak** badges, countdowns, budget status, and one-way **Cold** warnings when switching routes, after compaction, or past a model family's learned idle-expiry bound (never promising warm cache).
- **Live pricing overview, aliases & cache watch**: open **Pricing table** to search cloud models, inspect active peak/off-peak rates, simulate costs, and map local aliases; open **Cache watch** right beside it to inspect 45-day per-provider expiry thresholds, hit/timeout counts, and observed idle gaps.

<p align="center">
  <img src="docs/images/peak-pricing.png" alt="DeepSeek V4 peak/off-peak cost breakdown popover (64% peak share, save ¥2.07 off-peak) over Beijing-time peak-shaded dual-color trend bars" width="100%" />
</p>

<p align="center">
  <img src="docs/images/composer-pill.png" alt="Live composer peak-rate cost pill and Usage details popover showing active ×2 peak multiplier, off-peak countdown, peak share, off-peak savings, and today/monthly global budget rows" width="348" />
</p>

<p align="center">
  <img src="docs/images/pricing-table.png" alt="Live pricing overview dialog with model search, active DeepSeek V4 peak/off-peak schedule and ×2 rules, simulated billing, and alias associations" width="100%" />
</p>

<details>
<summary>Details: Model matching & cloud sync</summary>

- **Resolution order**: original ID → provider-prefix-stripped ID → upstream `aliasPatterns` (never guesses unknown models).
- **Cloud sync**: auto-syncs upstream rates on startup and retains the last valid mirror on validation failure; see [docs/pricing.md](./docs/pricing.md).

</details>

---

### 6. Range Bill Share Image

Open **Create bill share image** from the top of the **Export ▾** menu — it inherits the active date, project, model, and provider filters in a single-template side-by-side preview and control rail that reconciles directly with the stats view:

- Puts **total tokens** front and center above a 2×2 summary grid (total cost, **AI duration**, calls, cache hit), daily token bars, **Top 5 models**, and top project.
- The right rail provides **Today / Last 7 days / Last 30 days / Custom** (up to 366 days via the shared calendar picker), **Hide spend / Anonymize projects** privacy switches, a temporary **Include excluded providers** toggle, and single-row 2× PNG (`1120 × 1880`) copy or download actions.

<p align="center">
  <img src="docs/images/bill-share.png" alt="Bill share image dialog: a token-first single-template 30-day preview with AI duration, Top 5 models, and top project on the left, paired with date range, privacy switches, temporary include-excluded-providers toggle, and Copy/Download PNG controls on the right" width="100%" />
</p>

---

<!-- Time-limited: the 2026 Year in Review entry is only shown from 2026-12-01 through 2027-01-10.
     Starting 2027-01-11 remove this section and its image reference, but keep docs/images/annual-report*.png and the annual-report entry in screenshots.json. -->

## Limited-time: Year in Review

From December 1 through January 10 each year, a **Year in Review** button appears in the Usage Analytics header: it summarizes yearly tokens, activity heatmap, habits, spend & savings, and collaboration peaks across four draggable circular fan cards, with 2×2 grid / 1×4 vertical / single-card 2× PNG copy & download plus project/spend redaction toggles.

<p align="center">
  <img src="docs/images/annual-report.png" alt="2026 Year in Review fan cards dialog with yearly tokens, requests, spend, active days, activity heatmap, and 2× PNG share toolbar" width="100%" />
</p>

---

## Provider Quota & Subscriptions Overview

- **Global Subscriptions tab**: adds a **Subscriptions** tab to Usage Analytics (decoupled from `stats` queries so it opens immediately) showing all configured plans and balances in one grid, each with an inline **Include in cost** toggle.
- **Input-bar quota popover**: follows the selected provider to display remaining quotas and 14 cause-specific troubleshooting hints.

<p align="center">
  <img src="docs/images/global-quotas.png" alt="Global Subscriptions overview tab showing Zhipu GLM, OpenCode Go, DeepSeek account, and MiniMax Coding Plan quotas with inline Include in cost switches" width="100%" />
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/images/zhipu-plan-usage.png" alt="Zhipu GLM quota panel" />
      <br />
      <sub>Zhipu GLM Coding Plan</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/images/opencode-go-plan-usage.png" alt="OpenCode Go quota panel" />
      <br />
      <sub>OpenCode Go Plan</sub>
    </td>
  </tr>
</table>

| Provider | Quota metrics shown |
| --- | --- |
| **Zhipu GLM Coding Plan** (CN / International) | 5-hour, weekly (monthly on select plans) |
| **Zhipu GLM pay-as-you-go balance** | Account balance |
| **Kimi For Coding** | 5-hour, monthly |
| **Moonshot Kimi pay-as-you-go balance** | Account balance |
| **MiniMax Coding Plan** (CN / International) | 5-hour, weekly |
| **Xiaomi MiMo** (pay-as-you-go / Token Plan) | Account balance or plan windows (5-hour / weekly / monthly / daily) |
| **StepFun** | ¥ account balance |
| **OpenCode Go / Command Code / OpenKodo / Cline Pass** | 5-hour, weekly, monthly |
| **Ollama Cloud** | Monthly included allowance, purchased credits |
| **DeepSeek** (API key / Account) | ¥ balance / topped-up & granted balance |
| **SiliconFlow** (CN / International) | Account balance (¥ / $) |
| **OpenRouter** | $ remaining credits |
| **Sub2API** (relay, explicit `sub2api` route-key match) | Plan windows / remaining quota |
| **New API / One API / VoAPI** (relay, explicit route-key match) | Token quota (incl. unlimited used tracking) |
| **Magpie Gateway** | Auto-detected read-only upstream account quota cards |
| **Volcengine Ark Coding Plan / Agent Plan** (custom quota template) | 5-hour, weekly, monthly windows (dedicated IAM AK/SK on host) |
| **Alibaba Cloud Bailian / Qwen Token Plan** (Personal Edition, custom quota template, CN / International) | Monthly Credits usage, totals & reset time (dedicated RAM AK/SK on host) |

> Quota lookups run in the standalone `token-usage-quota` sub-component (enabled by default). Disable it on the DSH plugin detail page to stop all API key reads and balance requests. Safety boundary: relay adapters (Sub2API, New API / One API / VoAPI) match strictly by explicit route key, and Magpie probing is restricted to loopback hosts or explicitly named routes — **keys are never sent to unknown public domains**. Custom quota templates (Volcengine Ark, Alibaba Cloud Bailian / Qwen Token Plan) store credentials exclusively in DSH `credentials` on the host and never echo secrets to the browser. Not yet supported: Alibaba Cloud pay-as-you-go fund balance, ZenMux, Zhipu Team plan, Claude / Codex / Gemini / Grok official subscriptions, GitHub Copilot.

<details>
<summary>Magpie Gateway integration details</summary>

- **Zero config**: any OpenAI-compatible provider pointing at a Magpie gateway (`http://127.0.0.1:3425/v1` by default) is detected automatically via `hello`; loopback gateways need no key.
- **Cache-only reads (`?kept=1`)**: reads Magpie's local cache without triggering upstream refreshes; multi-account pools show mean level in the ring and per-account shares in the popover.

</details>

---

## dsh-go Native Surfaces

When connected through a `dsh-go` client on a host with `dsh-go-bridge`, the same `@laoyuehanni/dsh-token-usage` package automatically activates native UI surfaces (zero overhead on standard DSH Web / CLI hosts):

- **Composer capsule (`open-usage`)**: a single compact `Usage` pill above the composer (no full-width strip and no duplicate generic "Plugins" button). Tapping opens the focused **Chat usage** sheet inside a conversation, or the global dashboard from the new-chat screen.
- **Session overview card (`session-overview`)**: compact `overview.cards` summary mounted inside Session Details → Overview (cost, tokens, cache hit, top model, calls, output speed) with one-tap jump to the chat detail sheet.
- **Scoped native panel (`usage-panel`)**:
  - **Inside a chat** (from dock, overview card, or session tab): focused **Chat usage** sheet with session KPIs, dynamic sparkline, optional context-health callout, per-model spend, collapsible token breakdown (with live/last speed), and summary copy — without global range switchers or provider quota clutter.
  - **From All features** (global scope): two-tab dashboard switching in-place between **Usage** (`Today` / `7d` / `30d` segmented selector with range-matched sparklines, Top 6 models, collapsible breakdown) and **Quotas** (read-only in-process provider rings, balance/reset details, `emptyState` fallback, and deferred async force-refresh).

> Scope note: token usage statistics cover DSH sessions only; provider quotas query your configured provider accounts directly and reflect account-level remaining allowance.

---

## Configuration

All options can be edited on the plugin's **configuration card** in the host **Plugins** page (takes effect immediately, no restart) or in `cordis.yml`:

```yml
plugins:
  token-usage:
    path: D:/data/token-usage      # default: ~/.dsh/token-usage/ (auto-migrates history)
    pricingRegion: overseas        # domestic (Gitee, ¥) | overseas (GitHub, $)
    sidebarPinned: false           # true pins to sidebar; false keeps in More
    settingsSectionEnabled: true   # show or hide Settings → Token Usage
    contextHealthEnabled: false    # Beta: context checkup (off by default)
    agentToolEnabled: false        # register read-only token_usage_stats tool (off by default)
    requestPoolLimit: 20           # max rows in Live requests (1–1000, default 20)
    excludedCostProviders: []      # provider route keys excluded from billed cost (exclusion wins)
    providerCostMultipliers:       # custom per-provider billing multipliers (0.001–100, default 1)
      magpie: 0.5
    budget:
      daily: { cny: 20, usd: 3 }   # daily cap per currency (0 or omit = unlimited)
      monthly: { cny: 300, usd: 45 } # monthly cap per currency
      warnRatio: 0.8               # warning ratio (0.5–0.99, default 0.8)
      hardBlock: false             # true pauses new main/subagent chats at limit
      providers:                   # optional per-provider caps & hard-block overrides
        deepseek:
          daily: { cny: 10, usd: 0 }
          monthly: { cny: 150, usd: 0 }
          warnRatio: 0.8
          hardBlock: false
    alerts:                        # proactive reminders (dedupe/mute kept only in browser localStorage)
      enabled: true                # master switch (default true)
      inAppToast: true             # in-app toast reminders (default true)
      osNotification: false        # browser OS notifications (default false)
      peak:
        enabled: true              # peak/off-peak transition alerts (default true)
        leadMinutes: 10            # lead time before peak: 5 | 10 | 15 min (default 10)
        notifyOffPeak: true        # notify when entering off-peak (default true)
      budget:
        enabled: true              # budget warning/overage alerts (default true)
      contextAnomaly:
        enabled: true              # prefix cache-hit collapse alerts (default true)
  token-usage-quota:
    enabled: true                  # disable to stop key reads & quota requests
    intervalSec: 60                # poll interval in seconds (15–3600)
  token-usage-context-health:
    contextHealthEnabled: false    # Beta: context checkup (off by default)
    activeCompaction:
      enabled: false               # Beta: active compaction coordination (off by default)
      toolEnabled: false           # register active compaction tool
      advisoryEnabled: false       # enable background compaction advisories
    imageCompression:              # optional: compress model-bound request images only
      enabled: false               # off by default
      preset: balanced             # compact | balanced | quality
      maxLongEdge: 1280            # optional integer >= 64
      targetBytes: 256000          # optional integer >= 1024 and <= maxBytes
      maxBytes: 409600             # optional integer >= 1024
```

---

## Development

```sh
pnpm install
pnpm build:all
pnpm test                # vitest
dsh plugin --profile web add link:D:/plugins/dsh-token-usage
```

Rebuild and restart `dsh web` to apply host changes, or run `pnpm watch:client` for client hot reload. `lib/` is excluded from git and built fresh on `pnpm publish`.

<details>
<summary>Temporary host-only mount (without modifying profile)</summary>

Copy `cordis.example.yml` to `cordis.yml`, point `name` at the absolute `file://` URL of your `lib/index.js`, then run:

```sh
dsh web --patch <plugin-dir>/cordis.yml
```

</details>

---

[dsh]: https://github.com/deepseek-ai/deepseek-harness
