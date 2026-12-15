<div align="center">

<img src="./icon.svg" width="64" height="64" alt="dsh-token-usage icon" />

# dsh-token-usage

**All-in-one token usage, DeepSeek peak/off-peak & holiday billing, model performance, context health & provider quota plugin for [DeepSeek Harness (dsh)][dsh].**

<p>
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="awesome · DSH plugin" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/v/%40laoyuehanni%2Fdsh-token-usage?color=cb3837" alt="npm version" height="20" /></a>
  <a href="https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage"><img src="https://img.shields.io/npm/dm/%40laoyuehanni%2Fdsh-token-usage?color=0ea5e9" alt="npm downloads" height="20" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/dsh-%3E%3D0.2.1--rc.3-6366f1" alt="dsh >= 0.2.1-rc.3" height="20" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/LaoYueHanNi/dsh-token-usage" alt="MIT License" height="20" /></a>
</p>

[简体中文](./README.zh.md) · **English**

[Install](#install) · [Features](#features) · [Provider Quota](#provider-quota) · [Peak Pricing](#5-deepseek-peak--off-peak-pricing--cost-accounting) · [Configuration](#configuration) · [Development](#development)

</div>

<p align="center">
  <img src="docs/images/hero.jpg" alt="dsh-token-usage — Token Analytics, Peak Billing, Context Health & Quota Monitor for DeepSeek Harness" width="100%" />
</p>

---

## Highlights

| Capability | What you get |
| --- | --- |
| **DeepSeek Peak / Off-Peak & Holiday Pricing** | Accurate **Beijing-time (UTC+8)** billing for DeepSeek V4 weekday peak windows and all-day off-peak weekends & statutory public holidays, with cost-card peak/off-peak split and off-peak savings, trend chart peak shading and dual-color cost bars, request-pool peak tags, and live composer-pill peak/off-peak countdowns. |
| **Usage & Cost Dashboard** | Full-width sidebar dashboard + **Settings → Token Usage** across 5 dimensions, featuring an upgraded trend chart (4-bucket interval bars / cumulative stacked area, `Tokens \| Cost` toggle, and 24h bar drill-down), an **Activity habits** card in the dashboard's bottom-right slot (global streak, peak coding hours, 24h local distribution with peak bands, weekday/weekend & subagent delegation split), **6-view UTF-8 BOM CSV export**, and **390px narrow-viewport adaptation**. |
| **Spending Budget & Provider Cost Exclusion** | Independent daily/monthly caps for CNY and USD with customizable warning thresholds and optional 0 ms hot-reloaded **Pause new chats when exceeded**; plus per-provider-route **cost exclusion** (ideal for flat-rate subscriptions) that zeros billed cost and budget spend across all history while preserving full token stats and catalog reference prices. |
| **Session Usage, Rightbar Docking & Live Pool** | Dedicated **Usage** tab that docks independently per session between the main tab and the right sidebar (supporting native rightbar and `dsh-better-sidebar` with full filter/drill state preservation so you can track tokens and cost alongside chat), with a full-width trend chart and embedded model band, `Time \| Order` X-axis & `With aux` toggle, subagent drill-down, live request pool, and streaming speed estimates. |
| **Context Health & Active Compaction (Beta)** | Standalone in-package sub-component (`token-usage-context-health`, off by default): 5-bucket context occupancy bar with collapsible two-column **Composition** breakdown and detail popovers, dual-clock (cross-turn + intra-turn step-age) stale tool diagnostics, compaction break-even, opt-in active compaction coordination, and a global abnormal-session triage view. |
| **Read-Only Agent Query Tool** | Hot-toggleable `token_usage_stats` tool (off by default with zero extra schema token overhead) so the Agent can inspect usage, costs, budget status, and session context health directly in chat. |
| **Model Speed & Latency** | Streaming output speed (tok/s), time-to-first-token (TTFT), and request latency rankings across models. |
| **Cloud Pricing & Alias Mapping** | Automatic timestamp-accurate cost sync from [model-price-table](https://github.com/LaoYueHanNi/model-price-table) with ¥ / $ conversion, live peak/off-peak pricing overview, and local alias mapping. |
| **Provider Quota Monitor** | Input-bar quota ring & panel for Zhipu GLM, Kimi, MiniMax, OpenCode Go, Command Code, Ollama Cloud, OpenKodo, Cline Pass, DeepSeek, SiliconFlow, OpenRouter, and Magpie gateway, with 14 granular failure reasons and actionable troubleshooting hints. |

---

## Install

Requires **dsh `0.2.1-rc.3`** or newer.

```sh
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

> [!TIP]
> The package declares `dsh.bundle`, so `add` wires the plugin into the profile automatically — works out of the box, and the first startup idempotently backfills pre-install history (unreadable session logs are skipped and counted without interrupting sync).

**Update & Remove**

```sh
# Update
dsh plugin --profile web update @laoyuehanni/dsh-token-usage

# Remove (keeps data under $DSH_HOME/token-usage/ — delete manually if no longer needed)
dsh plugin --profile web remove @laoyuehanni/dsh-token-usage
```

**Alpha Preview Channel**

When an alpha preview is active, install the `alpha` dist-tag explicitly to try upcoming features early:

```sh
# Install or switch to the alpha preview
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@alpha

# Roll back to latest stable (update checks never prompt for downgrades, so specify @latest explicitly)
dsh plugin --profile web add @laoyuehanni/dsh-token-usage@latest
```

> [!NOTE]
> - **Restart DSH** after switching between `latest` and `alpha` so the new plugin bundle is loaded.
> - Optional Beta features (`contextHealthEnabled` and `activeCompaction.enabled`) default to off in `latest` and can be enabled anytime in the plugin settings card.

<details>
<summary>Upgrading from a legacy <code>github:</code> install (≤ 0.3.7, package name <code>dsh-token-usage</code>)?</summary>

GitHub direct installs have ended — the repository no longer carries prebuilt output. An in-place `update` from `github:` fails to load; remove the old name first, then install from npm:

```sh
dsh plugin --profile web remove dsh-token-usage
dsh plugin --profile web add @laoyuehanni/dsh-token-usage
```

Existing usage data under `$DSH_HOME/token-usage/` carries over untouched.

</details>

---

## Features

### 1. Full-Width Dashboard & Web Settings Page

- **Two synchronized surfaces & Activity habits**: the sidebar **Usage Analytics** entry opens a full-width dashboard (auto-collapses to one column on narrow viewports) and pairs **Runtime overhead** with an **Activity habits** card in the bottom-right slot — displaying your unfiltered **Global Streak**, **Peak hours** (the busiest contiguous 3-hour window with zero-request edge hours trimmed), **Off-peak share** (falling back to **Weekday share** for flat-rate workloads), a **24h distribution** micro bar chart with **Peak window** backdrop bands (counting completed main & compaction turns while excluding aux, web, and failed attempts), plus **Weekdays / Weekends**, **Top model**, and **Subagents** delegation splits (local habits follow the active filters while the streak stays global); **Settings → Token Usage** keeps the pure five-tab billing view (**Projects / Models / Sessions / Providers / Runtime overhead**) uncluttered.
- **Flexible filtering & navigation**: shared date range + project + model filters + `1d` / `7d` / `30d` shortcuts, and eight compact summary cards (with **failed** and **overhead** pills; when peak spend exists, the Cost card displays a **Peak XX%** pill whose hover popover breaks down peak vs. off-peak spend and calculates **Off-peak saves**). Sort rows by tokens, cost, or last activity; **Ctrl+click** a session row to jump directly to that conversation.
- **Interactive stacked trend chart**: both the dashboard and Settings page share **Tokens | Cost** and **Interval | Cumulative** toggles — interval mode renders four-bucket rounded stacked bars (cache read / input / cache write / output), a dashed non-zero mean line, and cost bars (automatically split into **peak amber + off-peak emerald** segments when peak billing applies); cumulative mode renders a four-bucket smooth stacked area with a hover left-bright/right-dimmed split and a glowing end anchor. Includes an interactive four-bucket legend (click to toggle, double-click to isolate and rescale the Y-axis), an adaptive HTML rich-card tooltip, and **24h single-day drill-down** by clicking any daily bar (with Beijing-time peak shading on single-day views) plus a one-click **Back to range** button.
- **Sidebar, budget, provider cost exclusion, export & responsive layout**: in the host **Plugins** page configuration card, toggle **Pin to sidebar**, **Show Token Usage in Settings**, **Context checkup (Beta, off by default)**, and **Enable Agent usage query tool**. Exclude flat-rate subscription routes from billing via **Include in cost** switches directly in the **Providers** list or via **Provider cost billing → Manage providers** in the plugin settings card — excluded routes zero out billed totals, daily/monthly budget spend, and hard-block checks across all history without touching raw JSONL logs while keeping usage counts and dimmed catalog reference prices, and can be toggled back anytime. When a daily or monthly **Spending budget** is configured, a compact **Global budget** progress strip appears beneath the KPI row (showing today/this month spend, exceeded tags, and an **Adjust** shortcut; enabling **Pause new chats when exceeded** synchronously blocks new main and subagent turns while allowing compaction and background calls to finish). Beside **Pricing** at the end of the filter bar, an **Export ▾** menu downloads 6 **UTF-8 BOM CSV** reports (Daily summary / By project / By model / By session / By provider / Request records) synced to the active filters and UI language, formula-injection guarded, uncapped for session summaries, and capped at the latest 50,000 rows for raw records. Dropdown popovers, KPI grids, and tables are viewport-clamped and adapted down to 390px viewports.

<p align="center">
  <img src="docs/images/token-usage.png" alt="Token Usage dashboard with global budget bar, four-bucket stacked trend chart, CSV export menu, five billing boards, and the Activity habits card" width="100%" />
</p>

<p align="center">
  <img src="docs/images/settings-usage.png" alt="Token Usage settings page with global budget strip, four-bucket stacked trend chart, CSV export menu, and five billing tabs" width="100%" />
</p>

<details>
<summary>Details: Provider dimension, project grouping & runtime overhead</summary>

- **Provider usage dimension & cost exclusion**: lists each provider route key with display name, relative bar, total tokens, cache hit rate, billed cost, and an inline **Include in cost** toggle. Dashboard and Settings remember their sort order (`tokens` vs `cost`) independently. Excluded providers zero out billed costs uniformly across totals, trend charts, budget guards, live request pool, CSV exports, and the Agent query tool while showing dimmed catalog reference prices (raw JSONL logs stay untouched). Usage without a route key (deleted logs, pre-route-key history, or global runtime overhead) stays in a dimmed **Missing provider** remainder row at the bottom with an explanatory tooltip — a known difference, not lost data.
- **Project grouping**: project rows aggregate every matching root session before the session list is capped; directory-tail grouping intentionally merges folders with the same final segment.
- **Live recording & runtime overhead**: records every provider-billed call in real time — main turns, context compaction, and auxiliary calls (Auto review, session-title generation, timeline report synthesis, reasoning translation). **Web tools** (`web_search`, `web_fetch`) record invocation count, query count, duration, and failure state; reported model tokens bill into totals/cost, while untokenized calls appear as counts only in the collapsible web-tools row. Session-attributed auxiliary calls also join that session's totals, trend, and request pool; the rest stay global under **Runtime overhead**. Auxiliary history starts recording after upgrading and cannot be backfilled.

</details>

---

### 2. Session Usage Tab & Live Request Pool

The conversation pane gains a **Usage** view tab beside **Chat** and **Trajectory**:

- **Right-sidebar docking (monitor usage while chatting)**: on hosts with a right sidebar (native rightbar or `dsh-better-sidebar`), click **Dock to right sidebar** in the **Usage** tab header to dock that session independently to the right rail while returning the main column to chat. The rail focuses on live tokens, cost, trend chart (with minimum-width horizontal scroll protection), and request details; clicking **Expand** or clicking the main **Usage** tab snaps back to the full-width tab with all filters and drill focus intact. Legacy hosts without right-sidebar services hide the dock button automatically.
- **Compact overview band & live composer pill**: a slim single-row overview band pairs six compact metric cards (successful requests with a hoverable per-class failure pill, cost with a hoverable **Peak XX%** split & off-peak savings popover, total tokens, cache hit rate, mean TTFT, and token speed) alongside a standalone **Token mix** interactive 4-bucket filter card (click to toggle, double-click to isolate; drops to a flat bar on narrow viewports), while the header anchors the scope switch on the left and the health pill on the right so toggling **Session / With subagents** keeps the buttons fixed in place. When the active model uses peak/off-peak pricing, the composer-dock cost pill displays a live **Peak / Off-peak** badge and countdown to the next switch (e.g. `Off-peak 12:00 · 30m left`, switching to `MM-DD HH:mm` across multi-day public holidays); when a spending budget is configured, the pill shows a warning/exceeded dot and its popover footer displays **Today’s budget** and **Monthly budget** rows plus over-budget guard status.
- **Full-width trend, model band & auxiliary layering**: the trend chart spans full width with an embedded model breakdown band beneath its divider — single-model sessions collapse into one compact row (preserving unpriced badges and alias-mapping affordances), while multi-model sessions expand a proportional color bar where clicking a model row highlights matching bars in the trend chart. In **Time** mode (spans ≤ 7 days), peak-scheduled models automatically overlay **Beijing-time peak shading** (skipping weekends and statutory public holidays). Switch the X-axis between **Time | Order** (interval Order bars adaptively fold to fit container width when narrowing and expand 1:1 as space allows). By default, the chart tracks the clean main-conversation context trajectory and folds system bypass calls (such as title generation and auto review) into cyan baseline diamond markers with hover details; when auxiliary calls exist, a **With aux** pill toggle in the trend header lets you expand them as visually dimmed bars.
- **Streaming estimates**: while a request is generating, both the **Latest request** card and every streaming row in the **Live requests** table show output tokens and instantaneous throughput estimated from the stream via a 3-second sliding window, prefixed with `~`. Token density is calibrated online with a per-`(provider, model)` EMA; polling speeds up to 500 ms while any request is streaming, then switches back to exact provider usage on completion.
- **Subagent & Team drill-down**: toggle **Session / With subagents** and drill into any child session. Recognizes subagent **semantic names** (DSH 0.2.2+, e.g. `researcher`, `agent-1`), shows a **Team mode** badge when agent-team collaboration is active, and marks remote **external subagents** as dimmed non-local rows.
- **Live request pool**: **Latest request** card plus a **Live requests** table (up to 19 recent attempts by default, configurable up to 1,000 via `requestPoolLimit`) tracking waiting, streaming, failed, and cancelled requests in real time, tagging peak-billed calls with a **Peak** badge (hover for multiplier), and providing inline low cache-hit diagnostics.
- **Context health (Beta)**: an anchor health pill in the session header, an expandable **net savings + working-set page-fault audit** badge on compaction rows, and a standalone **Context usage & health** card below the pool (5-bucket occupancy bar with expandable two-column **Composition** breakdown, cache stability, stale tool-output drag, compaction progress and break-even). The card explains every axis in plain language, never stores or shows tool output content or system prompt bodies, and degrades gracefully to structural diagnostics for unpriced models.

<p align="center">
  <img src="docs/images/usage-tab.png" alt="Session Usage tab with slim overview band, interactive token-mix card, full-width trend chart, live request pool, and 5-bucket context composition & two-column breakdown card" width="100%" />
</p>

---

### 3. Context Health Checkup (Beta)

Enable **Context checkup (Beta)** in the plugin card to unlock both surfaces. It is off by default to keep the billing view lean, and takes effect immediately after saving.

- **5-bucket context composition & two-column detail panel**: the primary occupancy bar splits static base overhead into **System prompt**, **Tool definitions**, **Chat & injected**, **Reasoning**, and **Tool results**, with a standalone banner beneath the legend noting the latest significant static-base shift (tool changes, prompt edits, skill injection, or compaction). A **Composition** toggle in the card header (auto-expanded when static base ≥ 25% of the context window, or opened directly by clicking a legend item) reveals a single-surface two-column breakdown marked **Sub-items are estimates**: **Fixed overhead** on the left (prompt sections & skill-catalog share, tool definitions grouped by **Built-in tools / MCP · server / Plugin tools**, and heaviest tools) and **Chat & runtime** on the right (conversation messages, auto-injected categories such as `AGENTS.md` / skill catalog / loaded skills / runtime info, and compaction summaries). Clickable metadata rows open lightweight secondary popovers listing individual tools or injection sources without exposing prompt or schema bodies.
- **Auto-compaction trigger formula**: the **Auto-compaction line** label in the context card is an interactive trigger. Hover, focus, or click to pin a compact academic popover rendered via a body portal. It shows the exact formula `T = ⌊min(W·R, W−O−H)⌋`, one-line plain-language definitions of the window capacity `W`, trigger ratio `R`, output reserve `O`, and compaction buffer `H` with their current values, an aligned numeric substitution derivation, and a small-window safeguard/override note when `W−O−H` falls below `⌊0.15W⌋`.
- **Per-Preset policy resolution**: the trigger line follows the active agent's Preset-scoped compaction policy, peer agents in the same Preset, `ctx.loader` merged declarations, host-global configuration, and built-in defaults, including `modelPolicies` and `retainTokens` overrides. Cache invalidation is keyed by a policy fingerprint, so the displayed line matches the actual trigger point.
- **Global checkup & active compaction collaboration**: the full-width dashboard provides peer **Token Usage | Context Checkup | Subscriptions** tabs. The checkup view shows a health distribution, currency-separated cumulative extra overhead (stale-tool re-reads, cache-invalidation premium, retries), and structural averages, paired with a dual-column **Abnormal sessions review** (filterable by project/cause, sortable by extra overhead, compaction pressure, stale outputs, or recent activity) and session-grouped **Active compaction interactions** (tracking total advisories, acceptance rate, and total tokens saved, with clickable detail popovers). The **Sessions** card in the billing view also provides an **Issues** toggle and an **Extra overhead** sort.

<p align="center">
  <img src="docs/images/global-context-health.png" alt="Global context checkup view with health distribution, extra overhead, abnormal sessions review, and session-grouped active compaction interactions" width="100%" />
</p>

<details>
<summary>Details: diagnostic axes, scanning & privacy</summary>

- **Three orthogonal axes**: prefix-cache locality (excluding first turns, the first turn after compaction/prune, the first turn after a model switch, and natural expiry after 5+ idle minutes), stale tool-output drag (only tool results still alive after the last successful compaction, counted past a 3-user-turn grace period and priced at the cache-read baseline without double-counting cache-invalidation premium), and capacity/pressure with compaction break-even and working-set page-fault audit.
- **Read-only and privacy-first**: the plugin never persists or displays tool output bodies; only truncated target summaries, token counts, and call/sequence references are kept. Clicking **View trail ↗** opens the host's official trajectory drawer, loading the turn first.
- **Historical scan**: the plugin card's **Start scan** backfills health metrics for existing sessions. Unreadable legacy logs are reported neutrally; sessions created while Beta was off are detected via the `contextHealthSyncedAt` stamp instead of being repeatedly prompted for a rescan.

</details>

---

### 4. Model Performance View

Switch any model table from usage to **mean output speed**, **time to first token (TTFT)**, and **request latency**:

- Untimed requests are excluded from performance metrics.
- Speed and TTFT means use streaming samples only; models with fewer than 5 streaming samples are flagged rather than ranked.
- Historical timing backfills automatically whenever the rollup format updates.

---

### 5. DeepSeek Peak / Off-Peak Pricing & Cost Accounting

Per-request cost is calculated live at each record's own timestamp (`¥` or `$` per million tokens), with full support for **DeepSeek V4 weekday peak windows and all-day off-peak weekends & public holidays**; unpriced models warn clearly and count as 0:

- **Unified Beijing time (UTC+8)**: daily peak windows and ISO weekdays always evaluate in Beijing time (`09:00–12:00`, `14:00–18:00` on weekdays for DeepSeek V4), so machines in any timezone match official billing identically.
- **All-day off-peak on statutory holidays & weekends**: consumes the holiday calendar from [model-price-table](https://github.com/LaoYueHanNi/model-price-table) (covering 2026–2027 Chinese statutory holidays), billing all weekday public holidays as well as Saturdays and Sundays (even on make-up workdays) at off-peak rates; calendar updates automatically trigger historical cost recalculation.
- **End-to-end peak visibility & savings**:
  - **Cost card**: shows a **Peak XX%** pill whenever peak spend exists, with a hover popover breaking down peak/off-peak costs and showing **Off-peak saves**;
  - **Trend chart & live pool**: splits cost bars into peak/off-peak stacked colors, overlays Beijing-time peak shading on 24h and ≤ 7-day session timelines (skipping weekends and public holidays), and tags peak calls in the request pool;
  - **Live composer pill**: displays a real-time **Peak / Off-peak** badge and countdown to the next transition (15-day lookahead covering 9-day Spring Festival breaks, formatting `MM-DD HH:mm` across multi-day holidays).
- **Live pricing overview & alias mapping**: click a priced model name to view its full rate table (showing weekday restrictions, **excl. holidays**, and `×2` peak multipliers), or open the **Pricing table** dialog in the filter bar to browse/search all cloud models with live active peak/off-peak rates, run simulated billing, and manage local **Model alias associations** (with revocation).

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
<summary>Details: Resolution order, cloud sync & upgrade notes</summary>

- **Resolution order**: full original ID → provider-prefix-stripped ID → upstream `aliasPatterns` (case-insensitive, preserving versions/variants; deprecated `aliases` ignored; unknown or ambiguous names are never guessed).
- **Cloud-first sync**: rates auto-sync on startup from [model-price-table](https://github.com/LaoYueHanNi/model-price-table) — submit pricing PRs upstream so every user benefits. Legacy hand-edited `pricing.json` files are ignored (kept on disk). An invalid feed retains the last valid mirror; when costs cannot be reliably repriced, usage remains visible while unreliable costs are hidden with a reason.
- **Unpriced models**: offer in-place search, full rule preview, explicit local alias association (which reprices history), and a prefilled upstream Issue draft (never auto-submitted).
- **Upgrading from ≤ 0.4.1 to ≥ 0.4.2**: triggers a one-time full rollup rebuild on first read.
- Full billing rule chain, feed format, and self-hosted mirror setup: [docs/pricing.md](./docs/pricing.md).

</details>

---

<!-- Time-limited: the 2026 Year in Review entry is only shown from 2026-12-01 through 2027-01-10.
     Starting 2027-01-11 remove this section and its image reference, but keep docs/images/annual-report*.png and the annual-report entry in screenshots.json. -->

## Limited-time: Year in Review

From December 1 through January 10 each year, a **Year in Review** entry appears in the Usage Analytics header (this round covers 2026): it folds the year's token totals, activity heatmap, working habits, cost with cache/off-peak savings, and collaboration peaks into four draggable fan cards. Export a 2×2 grid, a 1×4 vertical poster, or the current card as 2× PNG, save a self-contained offline HTML report, or redact project names and spend with the **Anonymize projects** and **Hide spend** toggles.

<p align="center">
  <img src="docs/images/annual-report.png" alt="2026 Year in Review overview card with yearly tokens, requests, spend, active days, a 365-day activity heatmap, first record, and busiest month" width="100%" />
</p>

---

## Provider Quota & Subscriptions Overview

- **Global Subscriptions tab**: the full-width Usage Analytics dashboard adds a peer **Subscriptions** tab listing every configured, supported subscription plan and account balance in one responsive grid (unconfigured and unsupported providers stay hidden). Each card includes an inline **Include in cost** toggle synced with the Providers billing card so flat-rate subscription providers can be excluded from pay-as-you-go spend totals with one click.
- **Input-bar quota popover**: an input-bar button (left of the model chip) follows the currently selected provider and opens a live remaining-quota panel (API-key providers reuse the inference key; DeepSeek account reads the signed-in balance):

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
| **Zhipu GLM Coding Plan** (CN / International) | 5-hour, weekly (some plans also monthly) |
| **Kimi For Coding** | 5-hour, monthly (legacy responses: weekly) |
| **MiniMax Coding Plan** (CN / International) | 5-hour, weekly |
| **OpenCode Go** | 5-hour, weekly, monthly |
| **Command Code** | 5-hour, weekly, monthly |
| **Ollama Cloud** | Monthly included allowance, purchased credits (legacy plans: 5-hour, weekly) |
| **OpenKodo** | 5-hour, weekly, monthly |
| **Cline Pass** | 5-hour, weekly, monthly |
| **DeepSeek** (official API key) | ¥ account balance |
| **DeepSeek Account** | Topped-up balance, granted balance |
| **SiliconFlow** (CN / International) | Account balance (¥ / $) |
| **OpenRouter** | $ remaining credits |
| **Magpie Gateway** | Aggregated upstream account quota cards scoped to the selected model's provider |

> Unsupported providers hide the button automatically; failed queries show cause-specific guidance (missing API key, signed-out DeepSeek account, 401/403 auth errors, 429 rate limit, timeout, non-JSON proxy/gateway interception, or changed upstream schema), color the trigger icon accordingly, and support inline retry with 390px narrow-viewport panel sizing. This capability runs in the standalone `token-usage-quota` (**Quota & balance lookup**) sub-component, enabled by default; the main component never reads API keys (it only syncs the public pricing mirror on startup). To stop all key reads and quota requests, turn off `token-usage-quota` under **Components** on the DSH plugin detail page, or set `enabled: false` under the `token-usage-quota` entry in `cordis.yml`. Not supported yet: Volcengine, ZenMux, Zhipu Team plan, Claude / Codex / Gemini / Grok official subscriptions, GitHub Copilot.

<details>
<summary>Magpie Gateway integration details</summary>

- **Zero config**: declare any OpenAI-compatible provider pointing at your Magpie gateway (`http://127.0.0.1:3425/v1` by default) — the plugin probes the gateway's `hello` endpoint automatically. Shared remote gateways read the gateway key from the provider's API key; loopback gateways need none.
- **Cache-only reads (`?kept=1`)**: cards follow model selection immediately before sending a request. Polling, opening the panel, and retrying only read Magpie's cache and never trigger upstream quota refreshes (refresh in Magpie when newer readings are needed).
- **Multi-account pools**: the input-bar ring displays the vendor pool's **mean level** colored by availability (yellow when one account is spent, red only when the entire pool is spent), while the panel lists every account's own share. Routing groups keep one level per vendor.

</details>

---

## Configuration

All options can be edited directly on this plugin's **configuration card** in the host **Plugins** page (changes apply immediately without restart), or configured in `cordis.yml`:

```yml
plugins:
  token-usage:
    path: D:/data/token-usage      # default: ~/.dsh/token-usage/ (migrates history automatically)
    pricingRegion: overseas        # domestic (Gitee, ¥ RMB) | overseas (GitHub mirror, $ USD)
    sidebarPinned: false           # true pins Usage Analytics to the sidebar; false keeps it in More
    settingsSectionEnabled: true   # show or hide Settings → Token Usage
    contextHealthEnabled: false    # Beta: context checkup (off by default; true enables session & global views)
    agentToolEnabled: false        # register read-only token_usage_stats tool (off = zero extra schema tokens)
    requestPoolLimit: 20           # max requests in Latest + Live requests (1–1000; omit for default 20)
    excludedCostProviders: []      # provider route keys excluded from billed cost & budget checks (keeps usage & reference price)
    budget:
      daily: { cny: 20, usd: 3 }   # daily spending limit per currency (0 or omit for no limit)
      monthly: { cny: 300, usd: 45 } # monthly spending limit per currency (0 or omit for no limit)
      warnRatio: 0.8               # warning ratio (0.5–0.99, shown as 50%–99% in UI; default 0.8)
      hardBlock: false             # true pauses new main/subagent chats at limit (compaction & aux still run)
  token-usage-quota:
    enabled: true                  # or toggle under Components on the plugin detail page (disabling stops key reads & quota requests)
    intervalSec: 60                # poll interval in seconds (15–3600)
  token-usage-context-health:
    contextHealthEnabled: false    # Beta: single-session & global context checkup (off by default)
    activeCompaction:
      enabled: false               # Beta: root-session active compaction coordination & observability (off by default)
```

> Changing `path` via the Plugins page migrates existing history automatically with no restart (blocked while a conversation is actively streaming). Spending budgets are stored separately for CNY and USD without auto-conversion. When `agentToolEnabled` is enabled, the Agent can call `token_usage_stats` (`range`, `from`/`to`, `groupBy`, `scope`, `sessionId`, `limit`) to query stats, budget status, and optional session context health; disabling it removes the tool schema on the very next turn.

---

## Development

```sh
pnpm install
pnpm build:all
pnpm test                # vitest
dsh plugin --profile web add link:D:/plugins/dsh-token-usage
```

Rebuild and restart `dsh web` to apply host changes, or run `pnpm watch:client` for client hot reload. `lib/` is intentionally excluded from git and built fresh on `pnpm publish`.

<details>
<summary>Temporary host-only mount (without modifying profile)</summary>

Copy `cordis.example.yml` to `cordis.yml`, point `name` at the absolute `file://` URL of your `lib/index.js`, then run:

```sh
dsh web --patch <plugin-dir>/cordis.yml
```

Data recording works in this mode; for UI development use the `link:` install above.

</details>

---

[dsh]: https://github.com/deepseek-ai/deepseek-harness
