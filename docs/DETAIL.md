![Token Usage Analytics Overview](images/hero.jpg)

Automatically tracks per-request tokens, latency, and cost across the **Usage Analytics** sidebar dashboard, **Settings → Token Usage**, and the conversation **Usage** tab (with per-session right-sidebar docking).

## Highlights

- **Multi-View Dashboard & Exports**: Break down usage by project, provider, model, session, and runtime overhead with top-bar filters, inline list search, 6 UTF-8 CSV exports, privacy-ready bill share images, and annual reports.
- **Peak/Off-Peak & Custom Multipliers**: Accurate Beijing-time DeepSeek weekday peak/off-peak and holiday pricing, plus per-provider billing exclusion and custom cost multipliers (`0.3×`/`0.5×`, etc.) without mutating raw logs.
- **Budgets & Proactive Alerts**: Global and per-provider daily/monthly caps with optional hard block, plus peak-switch, budget, and cache-drop alerts with one-click test and mute-today controls.
- **Live Session Request Pool**: Real-time TTFT, throughput, cache hit rate, quick status filters (failed / low-cache), subagent attribution, and side-rail docking.
- **19 Built-In Quota Adapters** (separate sub-component): Zhipu GLM, Kimi, MiniMax, Xiaomi MiMo, StepFun, DeepSeek, OpenRouter, Sub2API, New API, Magpie, and more—independently toggleable.
- **Context Checkup & Image Compression (Beta)**: Opt-in 5-bucket context breakdown, tool re-read ranking, active compaction, and request-pipeline image compression.

![Token Usage Dashboard](images/token-usage.png)

![DeepSeek Peak/Off-Peak Split & Savings](images/peak-pricing.png)

## Privacy & Notes

- **Local-First**: All usage logs stay locally in `~/.dsh/token-usage/`. The core component never reads API keys; only the separate **Quota & balance lookup** sub-component queries provider endpoints on demand.
- **Compatibility**: Works with `dsh >= 0.2.1-rc.3` (both 0.2.x and 0.3.x hosts). See the repository README for full configuration reference.
