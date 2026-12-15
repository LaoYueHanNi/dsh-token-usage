<div align="center">

<img src="./icon.svg" width="64" height="64" alt="dsh-token-usage icon" />

# dsh-token-usage

**Token usage analytics, DeepSeek peak/off-peak billing, model performance, context health & multi-provider quota monitor for [DeepSeek Harness (dsh)][dsh].**

<p>
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="awesome · DSH plugin" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/v/%40laoyuehanni%2Fdsh-token-usage?color=cb3837" alt="npm version" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/dm/%40laoyuehanni%2Fdsh-token-usage?color=0ea5e9" alt="npm downloads" height="20" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.3-6366f1" alt="dsh >= 0.2.1-rc.3" height="20" /></a>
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
| **Bill Share Image & Year in Review** | Export 2× PNG range bill cards (Spend / Token templates with privacy redaction), plus a seasonal 4-card Year in Review. |
| **Budgets & Provider Cost Exclusion** | Daily/monthly caps per currency (CNY / USD) with optional over-budget chat pause, plus one-click cost exclusion for flat-rate subscription providers. |
| **Session Usage & Rightbar Docking** | Dedicated **Usage** tab per conversation with right-sidebar docking, live request pool, streaming speed estimates, and subagent drill-down. |
| **Context Health (Beta)** | Opt-in sub-component: 5-bucket context composition, stale tool diagnostics, compaction break-even, global review, and active compaction coordination. |
| **Cloud Pricing & Model Speed** | Auto-synced [model-price-table](https://github.com/LaoYueHanNi/model-price-table) rates with local alias mapping, plus streaming output speed (tok/s), TTFT, and latency rankings. |
| **Multi-Provider Quota Monitor** | Live quota & balance popover for 13 providers including Zhipu GLM, Kimi, MiniMax, OpenCode Go, DeepSeek, SiliconFlow, OpenRouter, and Magpie gateway. |
| **Read-Only Agent Query Tool** | Hot-toggleable `token_usage_stats` tool (off by default, zero extra schema overhead) for in-chat usage, cost, and budget queries. |

---

## Install

Requires **dsh `0.2.1-rc.3`** or newer.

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

- **Five dimensions & Activity habits**: sidebar **Usage Analytics** and **Settings → Token Usage** share date, project, and model filters plus `1d`/`7d`/`30d` presets across Projects, Models, Sessions, Providers, and Runtime overhead (**Ctrl+click** a session to open it). The dashboard adds an **Activity habits** card (global streak, peak hours, 24h distribution, top model, and subagent share).
- **Interactive stacked trend chart**: toggle **Tokens | Cost** and **Interval | Cumulative**, click/double-click legend buckets to filter, click any day bar to drill into its 24h breakdown, and inspect peak/off-peak dual-color cost stacks.
- **Budgets, cost exclusion & export**: configure daily/monthly CNY & USD budgets with optional hard-block; exclude flat-rate providers from billed cost in one click; open **Export ▾** for range bill share images and 6 UTF-8 BOM CSV reports.

<p align="center">
  <img src="docs/images/token-usage.png" alt="Token Usage dashboard with global budget bar, four-bucket stacked trend chart, CSV export menu, five billing boards, and the Activity habits card" width="100%" />
</p>

<p align="center">
  <img src="docs/images/settings-usage.png" alt="Token Usage settings page with global budget strip, four-bucket stacked trend chart, CSV export menu, and five billing tabs" width="100%" />
</p>

<details>
<summary>Details: Provider cost exclusion, project grouping & runtime overhead</summary>

- **Provider cost exclusion**: excluded routes zero out billed totals across dashboards, trends, budgets, request pool, CSV exports, and the Agent tool while keeping dimmed catalog reference prices (raw JSONL logs stay untouched and reversible). Usage without a route key is grouped into a dimmed **Missing provider** remainder row.
- **Project grouping**: aggregates all matching root sessions; folders sharing the same final path segment are grouped together.
- **Runtime overhead**: records main turns, compaction, auxiliary calls (auto review, title generation, summaries), and web tools (`web_search`, `web_fetch`); session-attributed auxiliary calls also count toward that session.

</details>

---

### 2. Session Usage Tab & Live Request Pool

Each conversation gains a **Usage** tab beside **Chat** and **Trajectory**:

- **Right-sidebar docking**: dock any session's Usage view to the right rail (native rightbar or `dsh-better-sidebar`) to track live tokens, cost, and requests while chatting, then expand back with filters intact.
- **Overview band, trends & streaming estimates**: pairs 6 KPI cards with an interactive 4-bucket **Token mix** filter; supports **Time | Order** axes, an embedded model band, and a **With aux** toggle; estimates streaming output tokens and tok/s live (`~` prefix) over a 3-second window before switching to exact provider figures on completion.
- **Subagent drill-down & live pool**: switch **Session / With subagents** and drill into child sessions (with semantic subagent names and Team mode badges); track waiting, streaming, failed, and cancelled attempts with peak badges and low cache-hit diagnostics.

<p align="center">
  <img src="docs/images/usage-tab.png" alt="Session Usage tab with slim overview band, interactive token-mix card, full-width trend chart, live request pool, and 5-bucket context composition & two-column breakdown card" width="100%" />
</p>

---

### 3. Context Health Checkup (Beta)

Enable **Context checkup (Beta)** in the plugin settings card to unlock single-session and global diagnostics (off by default, applies immediately):

- **5-bucket composition & trigger formula**: breaks context into System prompt, Tool definitions, Chat & injected, Reasoning, and Tool results with an expandable two-column breakdown and metadata popovers; click **Auto-compaction line** to inspect `T = ⌊min(W·R, W−O−H)⌋` with live parameter values.
- **Global checkup & active compaction**: adds a **Context Checkup** tab to the dashboard summarizing health distribution, cumulative extra overhead (stale re-reads, cache misses, retries), abnormal session review, and opt-in active compaction interactions.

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

Switch any model table to **mean output speed (tok/s)**, **time to first token (TTFT)**, and **request latency**. Only timed streaming samples are counted; models with fewer than 5 streaming samples are flagged instead of ranked.

---

### 5. DeepSeek Peak / Off-Peak Pricing & Cost Accounting

Every request is priced at its own timestamp with full **DeepSeek V4 weekday peak & holiday off-peak** support:

- **Beijing time & holiday calendar**: evaluates weekday peak windows (`09:00–12:00`, `14:00–18:00` UTC+8) against the [model-price-table](https://github.com/LaoYueHanNi/model-price-table) holiday calendar — statutory holidays and weekends (including make-up workdays) bill off-peak all day.
- **End-to-end peak visibility**: Cost card hover popovers show peak/off-peak splits and potential off-peak savings; trend charts overlay peak shading and dual-color cost bars; the composer pill shows live **Peak / Off-peak** badges, countdowns, and budget status.
- **Live pricing overview & aliases**: open **Pricing table** to search cloud models, inspect active peak/off-peak rates, simulate costs, and map local aliases for unpriced models.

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

Open **Create bill share image** from the top of the **Export ▾** menu — it inherits the active date, project, and model filters with a side-by-side preview and control rail that reconciles directly with the stats view:

- Puts **total tokens** front and center above a 2×2 summary grid (total cost, **AI duration**, calls, cache hit), daily token bars, **Top 3 models**, and top project.
- The right rail provides **Today / Last 7 days / Last 30 days / Custom** (up to 366 days via the shared calendar picker), a temporary **Include excluded providers** toggle, and single-row 2× PNG (`1120 × 1880`) copy or download actions.

<p align="center">
  <img src="docs/images/bill-share.png" alt="Bill share image dialog: a token-first 30-day preview with AI duration and Top 3 models on the left, paired with date range, temporary include-excluded-providers toggle, and Copy/Download PNG controls on the right" width="100%" />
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

- **Global Subscriptions tab**: adds a **Subscriptions** tab to Usage Analytics showing all configured plans and balances in one grid, each with an inline **Include in cost** toggle.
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
| **Kimi For Coding** | 5-hour, monthly |
| **MiniMax Coding Plan** (CN / International) | 5-hour, weekly |
| **OpenCode Go / Command Code / OpenKodo / Cline Pass** | 5-hour, weekly, monthly |
| **Ollama Cloud** | Monthly included allowance, purchased credits |
| **DeepSeek** (API key / Account) | ¥ balance / topped-up & granted balance |
| **SiliconFlow** (CN / International) | Account balance (¥ / $) |
| **OpenRouter** | $ remaining credits |
| **Magpie Gateway** | Auto-detected read-only upstream account quota cards |

> Quota lookups run in the standalone `token-usage-quota` sub-component (enabled by default). Disable it on the DSH plugin detail page to stop all API key reads and balance requests. Not yet supported: Volcengine, ZenMux, Zhipu Team plan, Claude / Codex / Gemini / Grok official subscriptions, GitHub Copilot.

<details>
<summary>Magpie Gateway integration details</summary>

- **Zero config**: any OpenAI-compatible provider pointing at a Magpie gateway (`http://127.0.0.1:3425/v1` by default) is detected automatically via `hello`; loopback gateways need no key.
- **Cache-only reads (`?kept=1`)**: reads Magpie's local cache without triggering upstream refreshes; multi-account pools show mean level in the ring and per-account shares in the popover.

</details>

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
    excludedCostProviders: []      # provider route keys excluded from billed cost
    budget:
      daily: { cny: 20, usd: 3 }   # daily cap per currency (0 or omit = unlimited)
      monthly: { cny: 300, usd: 45 } # monthly cap per currency
      warnRatio: 0.8               # warning ratio (0.5–0.99, default 0.8)
      hardBlock: false             # true pauses new main/subagent chats at limit
  token-usage-quota:
    enabled: true                  # disable to stop key reads & quota requests
    intervalSec: 60                # poll interval in seconds (15–3600)
  token-usage-context-health:
    contextHealthEnabled: false    # Beta: context checkup (off by default)
    activeCompaction:
      enabled: false               # Beta: active compaction coordination (off by default)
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
