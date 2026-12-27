export type Lang = 'zh' | 'en'

export interface BilibiliVideoSpec {
  id: 'launch-pv' | 'update-digest'
  url: string
  bvid: string
  duration: string
  badge: Record<Lang, string>
  title: Record<Lang, string>
  summary: Record<Lang, string>
  chapters: { time: string; code: string; zh: string; en: string }[]
}

export interface ProviderSpec {
  id: string
  name: Record<Lang, string>
  metric: Record<Lang, string>
  iconFile?: string
  tone: string
  category: 'plan' | 'balance' | 'relay' | 'extra'
}

export type ShowcaseCategory =
  | 'all'
  | 'highlights'
  | 'dashboard'
  | 'billing'
  | 'session'
  | 'quota'
  | 'share'

export interface ShowcaseItem {
  id: string
  index: string
  category: Exclude<ShowcaseCategory, 'all'>
  files: Record<Lang, string>
  zhOnlyUi?: boolean
  featured?: boolean
  resolution: string
  painSolved: Record<Lang, string>
  title: Record<Lang, string>
  subtitle: Record<Lang, string>
  highlights: Record<Lang, string[]>
}

export const SITE_META = {
  pluginName: 'dsh-token-usage',
  packageName: __PLUGIN_PACKAGE__,
  version: __PLUGIN_VERSION__,
  dshRequirement: `dsh ${__PLUGIN_DSH_ENGINE__}`,
  modelCount: __PLUGIN_MODEL_COUNT__,
  installCommand: `dsh plugin --profile web add ${__PLUGIN_PACKAGE__}`,
  updateCommand: `dsh plugin --profile web update ${__PLUGIN_PACKAGE__}`,
  repoUrl: 'https://github.com/LaoYueHanNi/dsh-token-usage',
  releasesUrl: 'https://github.com/LaoYueHanNi/dsh-token-usage/releases',
  changelogUrl: 'https://github.com/LaoYueHanNi/dsh-token-usage/blob/main/CHANGELOG.md',
  npmUrl: 'https://www.npmjs.com/package/@laoyuehanni/dsh-token-usage',
  priceTableUrl: 'https://github.com/LaoYueHanNi/model-price-table',
  dshUrl: 'https://github.com/deepseek-ai/deepseek-harness',
  bilibiliPrimaryUrl: 'https://www.bilibili.com/video/BV1giUXzuEYC/',
} as const

export const BILIBILI_VIDEOS: BilibiliVideoSpec[] = [
  {
    id: 'launch-pv',
    url: 'https://www.bilibili.com/video/BV1giUXzuEYC/',
    bvid: 'BV1giUXzuEYC',
    duration: '02:00',
    badge: { zh: '全景宣传片 · 2K 60fps', en: 'Launch PV · 2K 60fps' },
    title: {
      zh: '【DSH 开源】dsh-token-usage：把每一笔费用算清',
      en: 'dsh-token-usage Full Tour: Account for Every Token & Cost',
    },
    summary: {
      zh: '一镜到底实录：云端定价同步、DeepSeek V4 峰谷核算、包月排费与中转倍率、会话右栏停靠、上下文体检、19 家配额矩阵与 2026 年度报告。',
      en: 'One-take walkthrough covering cloud pricing sync, DeepSeek V4 peak billing, flat-rate exclusions, right-rail docking, context health, 19-provider quotas, and Year in Review.',
    },
    chapters: [
      { time: '0:03', code: '01', zh: '云端定价同步 · 峰谷核算 · 包月排费算真账', en: 'Cloud pricing · peak billing · true spend' },
      { time: '0:31', code: '02', zh: '底栏倒计时 · 占比联动动画 · 右侧栏双向停靠', en: 'Composer pill · live bar mix · right-rail dock' },
      { time: '0:58', code: '03', zh: '5 桶上下文体检 · 触发公式 · 主动压缩与图片省流', en: '5-bucket checkup · formula · image compression' },
      { time: '1:20', code: '04', zh: '19 家适配矩阵 · 模型测速 · 晒单海报与年度报告', en: '19 adapters · speed board · share & annual report' },
    ],
  },
  {
    id: 'update-digest',
    url: 'https://www.bilibili.com/video/BV1SKSJzCEt3/',
    bvid: 'BV1SKSJzCEt3',
    duration: '01:14',
    badge: { zh: '四连更合集 · 2K 60fps', en: '4-Release Digest · 2K 60fps' },
    title: {
      zh: '【DSH 开源】dsh-token-usage 四连更：防掉缓存、52周热力图、侧栏常驻摘要',
      en: '4-Release Digest: Pre-send Cache Watch, 52-Week Heatmap & Sidebar Summary',
    },
    summary: {
      zh: '先讲清 3 大进阶痛点与 45 天单向生存分析原理，再逐一实机兑现发前「无缓存」预警、多周热力图下钻、自然周期环比日均、侧栏常驻摘要与阿里云百炼配额。',
      en: 'Explains the 45-day one-way cache survival model, then demonstrates Cold-cache composer alerts, multi-week heatmaps, natural-period KPI Δ%, sidebar summary, and Bailian quota.',
    },
    chapters: [
      { time: '0:03', code: 'S1', zh: '记清账之后的 3 大日常新痛点', en: '3 daily blindspots after tracking spend' },
      { time: '0:12', code: 'S2', zh: '45 天样本 + 14 天半衰期单向生存拟合原理', en: '45-day PAVA survival fitting mechanism' },
      { time: '0:23', code: 'M1', zh: '底栏发前「无缓存」预警与全局缓存观测弹窗', en: 'Pre-send Cold badge & Cache Watch dialog' },
      { time: '0:35', code: 'M2', zh: '52 周热力图下钻 · 侧栏迷你摘要 · 百炼配额', en: '52-week heatmap · sidebar summary · Bailian quota' },
    ],
  },
]

export const PROVIDERS: ProviderSpec[] = [
  { id: 'zhipu-plan', name: { zh: '智谱 GLM Plan', en: 'Zhipu GLM Plan' }, metric: { zh: '5h · 周 · 月窗口', en: '5h · Weekly · Monthly' }, iconFile: 'zhipu-plan.svg', tone: '#38bdf8', category: 'plan' },
  { id: 'zhipu-bal', name: { zh: '智谱按量余额', en: 'Zhipu Balance' }, metric: { zh: '¥ 账户余额', en: '¥ Account balance' }, iconFile: 'zhipu-bal.svg', tone: '#34d399', category: 'balance' },
  { id: 'kimi-plan', name: { zh: 'Kimi For Coding', en: 'Kimi For Coding' }, metric: { zh: '5h · 月窗口', en: '5h · Monthly' }, iconFile: 'kimi-plan.svg', tone: '#60a5fa', category: 'plan' },
  { id: 'kimi-bal', name: { zh: 'Moonshot 余额', en: 'Moonshot Balance' }, metric: { zh: '¥ 账户余额', en: '¥ Account balance' }, iconFile: 'kimi-bal.svg', tone: '#f4f4f5', category: 'balance' },
  { id: 'minimax', name: { zh: 'MiniMax Plan', en: 'MiniMax Plan' }, metric: { zh: '5h · 周窗口', en: '5h · Weekly' }, iconFile: 'minimax.svg', tone: '#fb7185', category: 'plan' },
  { id: 'deepseek-acc', name: { zh: 'DeepSeek 账号', en: 'DeepSeek Account' }, metric: { zh: '充值 + 赠金', en: 'Topped-up + Granted' }, iconFile: 'deepseek-acc.svg', tone: '#60a5fa', category: 'balance' },
  { id: 'deepseek-key', name: { zh: 'DeepSeek API', en: 'DeepSeek API' }, metric: { zh: '¥ 实时余额', en: '¥ Live balance' }, iconFile: 'deepseek-key.svg', tone: '#fbbf24', category: 'balance' },
  { id: 'mimo', name: { zh: '小米 MiMo', en: 'Xiaomi MiMo' }, metric: { zh: '套餐 / 余额', en: 'Plan / Balance' }, iconFile: 'mimo.svg', tone: '#fb923c', category: 'plan' },
  { id: 'stepfun', name: { zh: '阶跃星辰 StepFun', en: 'StepFun' }, metric: { zh: '¥ 账户余额', en: '¥ Account balance' }, iconFile: 'stepfun.svg', tone: '#60a5fa', category: 'balance' },
  { id: 'siliconflow', name: { zh: '硅基流动', en: 'SiliconFlow' }, metric: { zh: '¥ / $ 余额', en: '¥ / $ Balance' }, iconFile: 'siliconflow.svg', tone: '#a78bfa', category: 'balance' },
  { id: 'opencode', name: { zh: 'OpenCode Go', en: 'OpenCode Go' }, metric: { zh: '5h · 周 · 月', en: '5h · Weekly · Monthly' }, iconFile: 'opencode.svg', tone: '#f4f4f5', category: 'plan' },
  { id: 'cmdcode', name: { zh: 'Command Code', en: 'Command Code' }, metric: { zh: '5h · 周 · 月', en: '5h · Weekly · Monthly' }, iconFile: 'cmdcode.svg', tone: '#e4e4e7', category: 'plan' },
  { id: 'openkodo', name: { zh: 'OpenKodo', en: 'OpenKodo' }, metric: { zh: '5h · 周 · 月', en: '5h · Weekly · Monthly' }, iconFile: 'openkodo.svg', tone: '#fb923c', category: 'plan' },
  { id: 'cline', name: { zh: 'Cline Pass', en: 'Cline Pass' }, metric: { zh: '5h · 周 · 月', en: '5h · Weekly · Monthly' }, iconFile: 'cline.svg', tone: '#a3e635', category: 'plan' },
  { id: 'ollama', name: { zh: 'Ollama Cloud', en: 'Ollama Cloud' }, metric: { zh: '月内含 / 已购', en: 'Included / Credits' }, iconFile: 'ollama.svg', tone: '#f4f4f5', category: 'plan' },
  { id: 'openrouter', name: { zh: 'OpenRouter', en: 'OpenRouter' }, metric: { zh: '$ 剩余额度', en: '$ Credits' }, iconFile: 'openrouter.svg', tone: '#e4e4e7', category: 'balance' },
  { id: 'sub2api', name: { zh: 'Sub2API 中转', en: 'Sub2API Relay' }, metric: { zh: '显式路由匹配', en: 'Explicit route' }, iconFile: 'sub2api.svg', tone: '#34d399', category: 'relay' },
  { id: 'newapi', name: { zh: 'New API / One', en: 'New API / One' }, metric: { zh: '令牌可用额度', en: 'Token quota' }, iconFile: 'newapi.svg', tone: '#fbbf24', category: 'relay' },
  { id: 'magpie', name: { zh: 'Magpie 网关', en: 'Magpie Gateway' }, metric: { zh: '零配置多号聚合', en: 'Zero-config pool' }, iconFile: 'magpie.svg', tone: '#34d399', category: 'relay' },
  { id: 'custom', name: { zh: '百炼 / 火山方舟', en: 'Bailian / Ark' }, metric: { zh: '自定义模板 · 可关', en: 'Templates · Optional' }, tone: '#f59e0b', category: 'extra' },
]

export const SHOWCASE_ITEMS: ShowcaseItem[] = [
  {
    id: 'hero-overview',
    index: '01',
    category: 'dashboard',
    files: { zh: 'screenshots/hero_zh.jpg', en: 'screenshots/hero.jpg' },
    featured: true,
    resolution: 'Dual-locale · Full Suite',
    painSolved: { zh: '全链路可视化总览', en: 'Full-suite visibility' },
    title: { zh: 'dsh-token-usage 核心能力全景', en: 'dsh-token-usage Core Suite' },
    subtitle: {
      zh: '将本地 Token 账本、DeepSeek V4 峰谷计费、会话透视、上下文体检与 19 家多厂商配额无缝融入 DeepSeek Harness Web。',
      en: 'Unifies local token ledgers, DeepSeek V4 peak/off-peak billing, session telemetry, context checkups, and 19-provider quotas natively inside DSH Web.',
    },
    highlights: {
      zh: ['纯本地 JSONL 持久记录', '首次启动自动回填历史会话', '原生融入 DSH Web 深浅主题'],
      en: ['100% local JSONL storage', 'Auto-backfills history on first run', 'Native DSH Web theme integration'],
    },
  },
  {
    id: 'cache-pill',
    index: '02',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-cache-pill.png', en: 'shots/latest/shot-cache-pill.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 02 · 发消息前防掉缓存', en: 'Pain 02 · Pre-send cold-cache alert' },
    title: { zh: '底栏发前「无缓存」预警胶囊与实测依据浮层', en: 'Pre-send "Cold Cache" Composer Pill & Evidence Popover' },
    subtitle: {
      zh: '当静默时长超过该模型族拟合超时线、刚切模型路由或刚完成压缩时，输入框上方提前亮起「无缓存」微标，悬停即见近 45 天实测静默样本。',
      en: 'Lights up a one-way Cold cache warning badge right in the composer whenever idle duration exceeds the fitted expiry bound, after compaction, or on route switch.',
    },
    highlights: {
      zh: ['零轮询纯本地时钟计算', '只报单向风险，绝不误承诺还在缓存', '悬停查看拟合阈值与实测样本量'],
      en: ['Zero-polling local clock', 'One-way warning only', 'Hover popover cites 45-day samples'],
    },
  },
  {
    id: 'cache-dialog',
    index: '03',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-cache-dialog.png', en: 'shots/latest/shot-cache-dialog.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 02 · 各家 TTL 透明可查', en: 'Pain 02 · Transparent per-provider TTL' },
    title: { zh: '全局「缓存丢失观测」弹窗', en: 'Global Cache Survival Watch Dialog' },
    subtitle: {
      zh: '按「供应商 + 模型族」以 14 天半衰期 Weighted PAVA 独立拟合单向超时阈值，直观展示 ≤Xm 命中与 ≥Ym 超时丢失区间。',
      en: 'Fits independent expiry bounds per provider and model family using 14-day half-life Weighted PAVA, showing observed hit/miss idle intervals.',
    },
    highlights: {
      zh: ['45 天滚动样本自动更新', '样本不足自动保持「收集中」', '一眼横向对比各家厂商缓存寿命'],
      en: ['45-day rolling local samples', 'Stays Collecting until >=2 timeouts', 'Compare real cache TTL across providers'],
    },
  },
  {
    id: 'multi-week-heatmap',
    index: '04',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-heatmap-cover.png', en: 'shots/latest/shot-heatmap-cover.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 04 · 跨周节奏一眼看穿', en: 'Pain 04 · Multi-week sprint rhythm' },
    title: { zh: '12–52 周多周活跃热力图与按日 24h 下钻', en: '12–52 Week Activity Heatmap & 24h Drill-down' },
    subtitle: {
      zh: '支持 Token 绿阶与费用琥珀阶一键切换，跨周冲刺节奏清晰可见；点击任意活跃格直钻当日 24 小时分时柱图，返回自动恢复热力图。',
      en: 'Toggle emerald token tiers and amber spend tiers across 12–52 weeks; click any active cell to inspect its 24h hourly breakdown.',
    },
    highlights: {
      zh: ['Token 绿阶 ⇄ 费用琥珀阶', '点击活跃格钻入当日 24h 分时', '返回自动保留热力图视角'],
      en: ['Emerald Token ⇄ Amber Cost scales', 'Click cell for 24h breakdown', 'Back restores heatmap view'],
    },
  },
  {
    id: 'kpi-comparison',
    index: '05',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-kpi-hover.png', en: 'shots/latest/shot-kpi-hover.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 04 · 周期涨跌不再靠心算', en: 'Pain 04 · Effortless period-over-period Δ%' },
    title: { zh: '自然周期（本周/上周/上月）与主 KPI 环比日均', en: 'Natural Periods & KPI Δ% Daily Average Comparison' },
    subtitle: {
      zh: '顶栏一键切换本周、上周、上月，主 KPI 直接标注 Δ% 涨跌，不等长自然周自动对照双方日均，告别心算偏差。',
      en: 'Switch This Week / Last Week / Last Month in one click with Δ% deltas and fair daily-average comparison across partial weeks.',
    },
    highlights: {
      zh: ['本周 / 上周 / 上月自然周期', '不等长区间自动对比双期日均', '悬停浮层展开完整上下期明细'],
      en: ['Natural week & month presets', 'Fair daily average for unequal spans', 'Full comparison details on hover'],
    },
  },
  {
    id: 'dashboard-main',
    index: '06',
    category: 'dashboard',
    files: { zh: 'screenshots/token-usage_zh.png', en: 'screenshots/token-usage.png' },
    resolution: 'Dual-locale · Full-width Dashboard',
    painSolved: { zh: '痛点 01 · 全景真账看板', en: 'Pain 01 · True spend command center' },
    title: { zh: '用量分析全景大屏（五维榜单 + 活跃习惯卡）', en: 'Full-Width Usage Analytics Dashboard' },
    subtitle: {
      zh: '集全局与分供应商预算条、4 桶堆叠趋势图、6 视图 CSV 导出、项目/模型/会话/供应商/系统开销 5 维榜单及活跃习惯卡于一屏。',
      en: 'Combines global & per-provider budget strip, 4-bucket stacked trend chart, 6 CSV reports, 5 billing boards, and Activity habits card.',
    },
    highlights: {
      zh: ['包月排费与自定义折扣倍率实时生效', '长列表内置零请求瞬时搜索', '适配 390px 窄屏与 Ctrl+点击跳会话'],
      en: ['Live flat-rate exclusion & multipliers', 'Instant zero-request list search', 'Responsive down to 390px'],
    },
  },
  {
    id: 'peak-pricing',
    index: '07',
    category: 'billing',
    files: { zh: 'screenshots/peak-pricing_zh.png', en: 'screenshots/peak-pricing.png' },
    resolution: 'Dual-locale · Peak/Off-Peak',
    painSolved: { zh: '痛点 01 · 量化峰谷 2 倍差价', en: 'Pain 01 · Quantify ×2 peak surcharge' },
    title: { zh: 'DeepSeek V4 峰谷占比浮层与双色趋势柱', en: 'DeepSeek V4 Peak/Off-Peak Breakdown & Dual-Color Bars' },
    subtitle: {
      zh: '按北京时间（UTC+8）工作日峰时与法定节假日/周末全天谷时逐请求精算，直接告诉你「峰时占比多少、若错峰可省 ¥X」。',
      en: 'Calculates every request against Beijing-time weekday peak windows and statutory holiday calendars, quantifying exact potential off-peak savings.',
    },
    highlights: {
      zh: ['法定节假日与调休日自动全天谷时', '趋势图叠加峰时底纹与双色费用柱', '悬停直接显示错峰可省金额'],
      en: ['Holiday calendar all-day off-peak', 'Peak shading + dual-color cost stacks', 'Exact off-peak savings on hover'],
    },
  },
  {
    id: 'composer-pill',
    index: '08',
    category: 'billing',
    files: { zh: 'screenshots/composer-pill_zh.png', en: 'screenshots/composer-pill.png' },
    resolution: 'Dual-locale · Composer Popover',
    painSolved: { zh: '痛点 01 · 写代码顺手看峰谷与预算', en: 'Pain 01 · Peak countdown at your fingertips' },
    title: { zh: '输入栏实时峰谷倍率、倒计时与预算胶囊', en: 'Live Composer Peak Multiplier & Budget Popover' },
    subtitle: {
      zh: '紧贴对话输入框实时展示当前会话花费、×2 峰时倒计时与今日/本月预算进度，无需切去看板即可决定是否错峰。',
      en: 'Displays active ×2 peak multiplier, countdown to off-peak, session spend, and daily/monthly budget rows right in the composer.',
    },
    highlights: {
      zh: ['实时显示峰/谷倍率与切换倒计时', '跟随当前选中供应商跟踪分厂预算', '支持超限软提醒或硬熔断保护'],
      en: ['Live peak/off-peak countdown', 'Tracks selected provider budget', 'Optional hard-block protection'],
    },
  },
  {
    id: 'pricing-table',
    index: '09',
    category: 'billing',
    files: { zh: 'screenshots/pricing-table_zh.png', en: 'screenshots/pricing-table.png' },
    resolution: 'Dual-locale · Pricing Overview',
    painSolved: { zh: '痛点 01 · 告别过时价格表', en: 'Pain 01 · Always up-to-date rates' },
    title: { zh: `云端定价总览（${SITE_META.modelCount} 模型）、模拟试算与别名映射`, en: `Cloud Pricing Overview (${SITE_META.modelCount} Models), Simulator & Aliases` },
    subtitle: {
      zh: '自动同步国内 Gitee / 海外 GitHub 双源定价并内置离线种子兜底，支持自由输入 Token 试算不同模型单次成本与映射本地别名。',
      en: 'Auto-syncs dual-mirror upstream rates with bundled offline seed fallback, interactive cost simulation, and local model alias mapping.',
    },
    highlights: {
      zh: [`内置 ${SITE_META.modelCount} 款模型离线种子兜底`, '自定义场景模拟单次请求成本', '支持自定义价格覆盖与别名绑定'],
      en: [`${SITE_META.modelCount} bundled offline model rates`, 'Per-call cost simulator', 'Custom overrides & alias binding'],
    },
  },
  {
    id: 'usage-tab',
    index: '10',
    category: 'session',
    files: { zh: 'screenshots/usage-tab_zh.png', en: 'screenshots/usage-tab.png' },
    resolution: 'Dual-locale · Session Usage',
    painSolved: { zh: '痛点 03 & 04 · 边聊边看逐条请求', en: 'Pain 03 & 04 · Per-request session X-ray' },
    title: { zh: '单会话「用量」Tab、右栏停靠与实时请求池', en: 'Session Usage Tab, Right-Rail Dock & Live Request Pool' },
    subtitle: {
      zh: '对话内独立用量视图，支持一键停靠右侧栏边聊边看；含 6 枚 KPI、4 桶交互过滤、实时流式 tok/s 估算与失败/低缓存快筛。',
      en: 'Dedicated per-conversation Usage tab with one-click right-sidebar docking, 6 KPIs, 4-bucket filter, live tok/s, and failed/low-cache quick filters.',
    },
    highlights: {
      zh: ['大屏 ⇄ 右侧栏零缩放丝滑双向切换', '流式输出实时估算 tok/s 与 TTFT', '支持子代理下钻与逐条请求精确计价'],
      en: ['Seamless right-rail docking', 'Live streaming tok/s & TTFT', 'Subagent drill-down & exact per-call pricing'],
    },
  },
  {
    id: 'global-context-health',
    index: '11',
    category: 'session',
    files: { zh: 'screenshots/global-context-health_zh.png', en: 'screenshots/global-context-health.png' },
    resolution: 'Dual-locale · Context Checkup',
    painSolved: { zh: '痛点 03 · 揪出 MCP 重读与大图黑洞', en: 'Pain 03 · Expose MCP drag & image bloat' },
    title: { zh: '全局上下文体检、MCP 重读排行与主动压缩协同', en: 'Global Context Health, MCP Re-read & Active Compaction' },
    subtitle: {
      zh: '汇总全库健康度分布、陈旧工具与 MCP 反复重读排行、主动压缩决策留痕，以及请求图片无感压缩省流视图。',
      en: 'Summarizes health distribution, stale tool & MCP re-read rankings, active compaction logs, and request image bandwidth savings.',
    },
    highlights: {
      zh: ['隐私优先：仅存脱敏摘要不存代码原文', '精准定位反复重读的 MCP 与工具', '请求图片无感压缩立省自建网关带宽'],
      en: ['Privacy-first redacted metadata only', 'Pinpoints heavy MCP & tool re-reads', 'Image compression slashes upload traffic'],
    },
  },
  {
    id: 'sidechat-drilldown',
    index: '12',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-sidechat.png', en: 'shots/latest/shot-sidechat.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 04 · 侧边对话归属清晰不混账', en: 'Pain 04 · Clean side-chat attribution' },
    title: { zh: '侧边对话独立归属与下钻表', en: 'Side Conversation Attribution & Drill-down' },
    subtitle: {
      zh: '将 DSH 侧边对话准确归属到主会话，在用量页与子代理清晰区分，即便侧边对话已归档依然支持钻入明细与返回父会话。',
      en: 'Attributes side conversations to their parent session, cleanly separated from subagents with drill-down even after archiving.',
    },
    highlights: {
      zh: ['主会话 / 含子代理 / 含侧边三态切换', '独立下钻表查看侧边对话精确开销', '归档侧边对话亦可完整回溯'],
      en: ['Session / Subagents / Side chats toggle', 'Dedicated side-chat drill-down table', 'Archived side chats stay inspectable'],
    },
  },
  {
    id: 'micro-cost',
    index: '13',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-micro-cost.png', en: 'shots/latest/shot-micro-cost.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 01 · 不再把小额计费误看成 0 元', en: 'Pain 01 · Distinguish sub-cent spend from 0.00' },
    title: { zh: '极小额 <0.01 统一精度展示与悬停精确值', en: 'Unified <0.01 Sub-cent Cost Display' },
    subtitle: {
      zh: '将 (0, 0.01) 区间的微小调用统一呈现为 <0.01，一眼区分真实免费（0.00）与极小额扣费，悬停浮层查看完整四位小数。',
      en: 'Renders sub-cent spend as <0.01 instead of rounding down to 0.00, showing full decimal precision on hover.',
    },
    highlights: {
      zh: ['告别 <0.01 被四舍五入成 0.00 的误导', '悬停浮层呈现四位精确金额', '看板、请求池与预算条口径统一'],
      en: ['No more misleading 0.00 rounding', 'Full precision tooltip on hover', 'Consistent across all views'],
    },
  },
  {
    id: 'global-quotas',
    index: '14',
    category: 'quota',
    files: { zh: 'screenshots/global-quotas_zh.png', en: 'screenshots/global-quotas.png' },
    resolution: 'Dual-locale · 19 Providers',
    painSolved: { zh: '痛点 04 · 19 家套餐余额一屏看齐', en: 'Pain 04 · 19 providers in one grid' },
    title: { zh: '全局「订阅额度」总览墙与行内排费开关', en: 'Global Subscriptions & Quota Overview Grid' },
    subtitle: {
      zh: '与统计查询完全解耦实现秒开，一屏汇总智谱 GLM、OpenCode Go、DeepSeek、MiniMax 等所有已配套餐与余额，支持行内一键排费。',
      en: 'Decoupled from stats for instant loading — displays all configured plans and balances in one grid with inline Include-in-cost switches.',
    },
    highlights: {
      zh: ['与统计查询解耦，切页零等待秒开', '包月卡片行内一键切换是否计入总账', '独立子组件随时可彻底关闭停止联网'],
      en: ['Instant load decoupled from stats', 'Inline flat-rate billing exclusion', 'Standalone sub-plugin fully toggleable'],
    },
  },
  {
    id: 'bailian-quota',
    index: '15',
    category: 'highlights',
    files: { zh: 'shots/latest/shot-bailian-quota.png', en: 'shots/latest/shot-bailian-quota.png' },
    zhOnlyUi: true,
    resolution: '2560 × 1440 · 2K',
    painSolved: { zh: '痛点 04 · 自定义模板无缝扩展', en: 'Pain 04 · Extensible custom quota templates' },
    title: { zh: '阿里云百炼 / Qwen Token Plan 配额卡片', en: 'Alibaba Cloud Bailian Token Plan Quota' },
    subtitle: {
      zh: '通过内置自定义模板接入百炼个人版月度 Credits 用量与重置时间；RAM 子账号 AK/SK 仅存宿主 credentials，绝不回传浏览器。',
      en: 'Tracks monthly Credits usage and reset time via built-in custom template with host-only RAM AK/SK storage.',
    },
    highlights: {
      zh: ['宿主侧 RAM ACS3 签名换票', '凭据永不暴露给前端浏览器', '内置 RAM / 控制台双层排障指引'],
      en: ['Host-side RAM ACS3 signing', 'Secrets never leave host process', 'Built-in two-tier troubleshooting'],
    },
  },
  {
    id: 'zhipu-quota',
    index: '16',
    category: 'quota',
    files: { zh: 'screenshots/zhipu-plan-usage_zh.png', en: 'screenshots/zhipu-plan-usage.png' },
    resolution: 'Dual-locale · Composer Quota',
    painSolved: { zh: '痛点 04 · 不离开对话查 5h/周窗口', en: 'Pain 04 · Check 5h/weekly window in-place' },
    title: { zh: '智谱 GLM Coding Plan 输入栏实时浮层', en: 'Zhipu GLM Coding Plan Composer Popover' },
    subtitle: {
      zh: '跟随当前选中的模型自动切换厂商配额浮层，呈现 5 小时、周、月多窗口进度环与精确重置倒计时，同时覆盖国内与海外端点。',
      en: 'Follows the active provider in the composer to display 5h, weekly, and monthly quota rings with exact reset timers.',
    },
    highlights: {
      zh: ['跟随对话模型自动切换对应厂商', '支持国内版与海外版端点', '内置 14 种细分报错原因排障提示'],
      en: ['Auto-follows active chat provider', 'CN & International endpoints', '14 cause-specific hints'],
    },
  },
  {
    id: 'opencode-quota',
    index: '17',
    category: 'quota',
    files: { zh: 'screenshots/opencode-go-plan-usage_zh.png', en: 'screenshots/opencode-go-plan-usage.png' },
    resolution: 'Dual-locale · Multi-Window Plan',
    painSolved: { zh: '痛点 04 · 编码计划余量零盲猜', en: 'Pain 04 · Never hit coding plan caps blind' },
    title: { zh: 'OpenCode Go 多窗口额度监控', en: 'OpenCode Go Multi-Window Monitor' },
    subtitle: {
      zh: '完整支持 OpenCode Go / Command Code / OpenKodo / Cline Pass 等多窗口订阅计划，余量偏低自动着色提醒。',
      en: 'Covers OpenCode Go, Command Code, OpenKodo, and Cline Pass multi-window plans with color-coded low-quota alerts.',
    },
    highlights: {
      zh: ['5h / 周 / 月三窗口同屏进度', '安全边界：绝不向未知公网发送 Key', '低余量自动高亮警示'],
      en: ['5h / weekly / monthly windows', 'Zero blind probing of unknown hosts', 'Color-coded low-quota warnings'],
    },
  },
  {
    id: 'settings-usage',
    index: '18',
    category: 'dashboard',
    files: { zh: 'screenshots/settings-usage_zh.png', en: 'screenshots/settings-usage.png' },
    resolution: 'Dual-locale · Settings Page',
    painSolved: { zh: '痛点 04 · 不占侧栏也能全功能查账', en: 'Pain 04 · Full analytics inside Settings' },
    title: { zh: '设置 → Token 用量统计页', en: 'Settings → Token Usage Page' },
    subtitle: {
      zh: '即便关闭侧栏常驻入口，仍可在 DSH 设置页使用完整筛选器、预算条、趋势图、五维榜单与导出能力。',
      en: 'Access full filters, budget bar, trend charts, five billing tabs, and exports inside DSH Settings even with sidebar entry hidden.',
    },
    highlights: {
      zh: ['与大屏共享全部筛选与预算能力', '可在插件卡片热切换显隐', '支持导出区间账单图与 6 份 CSV'],
      en: ['Shared filters & budgets with dashboard', 'Hot-toggleable in plugin settings', 'Direct access to share & CSV export'],
    },
  },
  {
    id: 'bill-share',
    index: '19',
    category: 'share',
    files: { zh: 'screenshots/bill-share_zh.png', en: 'screenshots/bill-share.png' },
    resolution: 'Dual-locale · 1120 × 1880 (2× PNG)',
    painSolved: { zh: '一键脱敏晒出高颜值 Token 账单', en: 'Privacy-safe 2× PNG bill sharing' },
    title: { zh: '区间账单分享图（2× 暗黑海报）', en: 'Range Bill Share Image (2× PNG)' },
    subtitle: {
      zh: '继承当前筛选条件生成 2× 高清暗黑账单海报，突出总 Token、AI 陪伴时长与 Top 5 模型，自带「隐藏费用」与「项目匿名化」隐私开关。',
      en: 'Generates 2× dark bill cards matching active filters — highlighting total tokens, AI duration, Top 5 models, with hide-spend & anonymize-project toggles.',
    },
    highlights: {
      zh: ['隐藏费用 + 项目匿名化双隐私保护', '一键复制剪贴板或下载 2× PNG', '支持今日 / 7 天 / 30 天 / 自定义区间'],
      en: ['Hide-spend & anonymize-project toggles', 'One-click clipboard copy or PNG download', 'Today / 7d / 30d / custom range'],
    },
  },
  {
    id: 'annual-report',
    index: '20',
    category: 'share',
    files: { zh: 'screenshots/annual-report_zh.png', en: 'screenshots/annual-report.png' },
    resolution: 'Dual-locale · Seasonal 4-Card Deck',
    painSolved: { zh: '装完回填全年数据，即刻生成年度账单', en: 'Instant full-year recap after backfill' },
    title: { zh: '2026 年度报告（四卡可拖拽扇形展示）', en: '2026 Year in Review (4 Interactive Fan Cards)' },
    subtitle: {
      zh: '每年 12 月至次年 1 月自动解锁，汇聚全年 Token、活跃热力图、编程习惯、峰谷省钱与协作峰值，支持 2×2 宫格 / 1×4 长图导出。',
      en: 'Unlocks every Dec–Jan with four draggable fan cards summarizing annual tokens, heatmap, coding habits, peak savings, and 2×2 / 1×4 PNG export.',
    },
    highlights: {
      zh: ['四张主题卡片支持拖拽翻阅', '2×2 宫格 / 1×4 长图 / 单卡 2× 导出', '装完自动回填历史即刻可看'],
      en: ['4 draggable themed fan cards', '2×2 grid / 1×4 vertical / single-card export', 'Auto-backfills full-year history'],
    },
  },
]

export function assetUrl(relativePath: string): string {
  const base = import.meta.env.BASE_URL || '/'
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  const clean = relativePath.replace(/^\/+/, '')
  return `${normalizedBase}${clean}`
}

export function pageUrl(relativePage: string): string {
  const base = import.meta.env.BASE_URL || '/'
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  const clean = relativePage.replace(/^\/+/, '')
  return `${normalizedBase}${clean}`
}
