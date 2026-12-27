import { SITE_META, type Lang, type ShowcaseCategory } from './site'

export type CopyText = Record<Lang, string>

export const NAV = {
  pains: { zh: '痛点与演示', en: 'Why & Demos' },
  providers: { zh: '19 家配额', en: '19 Providers' },
  video: { zh: 'B 站宣传片', en: 'Videos' },
  trust: { zh: '隐私边界', en: 'Privacy' },
  install: { zh: '安装', en: 'Install' },
  showcase: { zh: '实机截图', en: 'Showcase' },
  changelog: { zh: '更新日志', en: 'Changelog' },
} as const

export const HERO = {
  eyebrow: {
    zh: 'DEEPSEEK HARNESS (DSH) 本地用量与成本插件',
    en: 'LOCAL ANALYTICS & COST PLUGIN FOR DEEPSEEK HARNESS',
  },
  line1: {
    zh: '每一笔 Token 与费用，',
    en: 'Every Token & Cost in DSH,',
  },
  line2: {
    zh: '事前防踩坑 · 每笔算真账',
    en: 'Warned Early · Accounted True',
  },
  desc: {
    zh: `不再对 DeepSeek V4 峰谷 2 倍差价、静默缓存突然过期、包月混算虚高账单和 19 家分散额度两眼一抹黑。纯本地记录、${SITE_META.modelCount} 款模型云端定价、发前无缓存预警与上下文体检，装完自动回填历史立刻看清真账。`,
    en: `Stop guessing ×2 peak rates, silent cache expirations, mixed flat-rate totals, and 19 scattered provider quotas. 100% local ledger, ${SITE_META.modelCount} cloud model rates, pre-send cold-cache alerts, and context checkups with automatic history backfill.`,
  },
  ctaShowcase: { zh: '浏览 20 张实机截图', en: 'Explore 20 Live Screenshots' },
  ctaBili: { zh: 'B 站看 2K 宣传片', en: 'Watch 2K PV on Bilibili' },
  ctaGithub: { zh: 'GitHub 源码', en: 'GitHub' },
  stats: [
    { value: `${SITE_META.modelCount}`, label: { zh: '内置云端定价模型', en: 'Cloud-synced model rates' } },
    { value: '19+', label: { zh: '多厂商配额与余额适配', en: 'Provider quota adapters' } },
    { value: '100%', label: { zh: '纯本地账本 · 零遥测', en: 'Local ledger · Zero telemetry' } },
    { value: '5s', label: { zh: '一行命令装完自动回填', en: 'One command + auto backfill' } },
  ],
} as const

export const PAIN_HEADER = {
  eyebrow: { zh: 'WHY DSH-TOKEN-USAGE · 四大高频痛点', en: 'WHY DSH-TOKEN-USAGE · 4 REAL PAIN POINTS' },
  title: {
    zh: '高频用 AI 写代码，最容易悄悄踩这 4 个坑',
    en: '4 hidden traps when coding heavily with AI agents',
  },
  desc: {
    zh: '下面每段动画都会先重演「没装插件时的踩坑现场」，再演示装上 dsh-token-usage 后的真实解法——支持随时点击顶部步骤切换或重播。',
    en: 'Each live stage replays the real friction without the plugin, then walks through how dsh-token-usage solves it — click any step tab or replay anytime.',
  },
} as const

export interface PainSpec {
  index: string
  accent: string
  solveAccent: string
  tag: CopyText
  title: CopyText
  desc: CopyText
  symptoms: CopyText[]
  solutionTitle: CopyText
  solutions: CopyText[]
}

export const PAINS: PainSpec[] = [
  {
    index: '01',
    accent: '#fb7185',
    solveAccent: '#fbbf24',
    tag: { zh: '账单黑盒', en: 'Billing Blindspot' },
    title: {
      zh: '峰谷差价 2 倍、包月和中转混算，根本算不清真账',
      en: 'Peak ×2 surcharges, flat-rate plans, and relay discounts hide your real spend',
    },
    desc: {
      zh: 'DeepSeek V4 工作日峰时翻倍、周末和法定节假日全天谷时；再加上智谱 / Kimi 包月套餐和中转站折扣，平台账单和原始 Token 数完全反映不出你究竟花了多少钱。',
      en: 'Weekday peak windows double costs while statutory holidays bill off-peak all day. Mixed with flat-rate subscriptions and relay discounts, raw token totals wildly distort real spend.',
    },
    symptoms: [
      { zh: '包月路线把按量总账顶虚高一倍', en: 'Flat-rate plans inflate metered totals' },
      { zh: '峰谷与节假日规则全靠人脑心算', en: 'Manual guesswork on peak & holiday windows' },
      { zh: '中转折扣与极小额扣费糊成一团', en: 'Relay discounts & sub-cent calls get obscured' },
    ],
    solutionTitle: { zh: '逐请求精算 + 随时可逆的真账视图', en: 'Per-request exact pricing + reversible true-spend view' },
    solutions: [
      { zh: `内置 ${SITE_META.modelCount} 模型云端定价（Gitee / GitHub 双源同步 + 离线种子兜底）`, en: `${SITE_META.modelCount} cloud-synced model rates with dual mirrors & offline seed fallback` },
      { zh: '包月路线一键排除计费 + 分供应商自定义倍率（0.001×–100×），原始日志零改动', en: 'One-click flat-rate exclusion & per-provider multipliers without altering raw logs' },
      { zh: '北京时间峰谷/节假日自动判定，直接算出「若全部错峰可省 ¥X」', en: 'Beijing-time peak/holiday engine quantifies exact potential off-peak savings' },
    ],
  },
  {
    index: '02',
    accent: '#fb7185',
    solveAccent: '#34d399',
    tag: { zh: '缓存盲区', en: 'Silent Cache Expiry' },
    title: {
      zh: '倒杯水回来发一句，前缀缓存突然过期全额重算',
      en: 'Step away for 15 minutes and suddenly pay 6× full input cost',
    },
    desc: {
      zh: '各家厂商前缀缓存 TTL 从不公开，静默几分钟、切换供应商或刚触发压缩后再发一条长对话，输入费瞬间暴涨数倍，却只能事后看着扣完费的账单干瞪眼。',
      en: 'Providers rarely publish exact cache TTLs. Pause briefly, switch routes, or compact, and your next turn silently recomputes the entire prefix at full price.',
    },
    symptoms: [
      { zh: '各模型实际缓存寿命全靠猜', en: 'Real per-model cache TTL is a black box' },
      { zh: '发完扣完钱才发现命中率跌破 15%', en: 'Only discovered after paying full input cost' },
      { zh: '切换模型或刚压缩后忘记缓存已失效', en: 'Easy to miss invalidation after switches' },
    ],
    solutionTitle: { zh: '45 天单向生存分析 · 发消息前提前亮警灯', en: '45-day one-way survival model · Pre-send alert' },
    solutions: [
      { zh: '按「供应商 + 模型族」收集近 45 天真实停顿样本，14 天半衰期 Weighted PAVA 拟合超时线', en: '14-day half-life Weighted PAVA fitting per provider & model family from 45-day samples' },
      { zh: '静默越线 / 切模型 / 刚压缩时，输入框底栏胶囊提前亮起「无缓存」徽标', en: 'Composer pill flips to "Cold" before you send on timeout, route switch, or compaction' },
      { zh: '严格单向预警，绝不瞎承诺「缓存一定还在」；零轮询纯本地时钟计算', en: 'Strict one-way risk warning (never promises warm cache) via zero-polling local clock' },
    ],
  },
  {
    index: '03',
    accent: '#fbbf24',
    solveAccent: '#34d399',
    tag: { zh: '上下文黑洞', en: 'Context Bloat' },
    title: {
      zh: '对话越聊越慢越贵，不知哪条 MCP 或大图在拖垮窗口',
      en: 'Long chats slow down and burn money with invisible MCP & image drag',
    },
    desc: {
      zh: '历史工具与 MCP 返回体在后续每轮被反复重读；高清截图原样塞进每次请求，既悄悄填满上下文触发压缩，又把自建代理或服务器的上传带宽吃满。',
      en: 'Stale tool and MCP outputs get re-read on every turn while full-res screenshots inflate payloads, triggering premature compaction and saturating gateway bandwidth.',
    },
    symptoms: [
      { zh: '不知道窗口究竟被工具还是思考占满', en: 'No breakdown of system vs stale tool outputs' },
      { zh: '自动压缩线像黑盒，突然就被截断', en: 'Opaque auto-compaction trigger threshold' },
      { zh: '高清截图重复上传吃爆自建服务器流量', en: 'Uncompressed images burn self-hosted bandwidth' },
    ],
    solutionTitle: { zh: '5 桶透明体检 + 主动压缩协同 + 图片无感省流', en: '5-bucket X-ray + active compaction + image savings' },
    solutions: [
      { zh: '5 桶上下文拆解 + 透明展示 T = ⌊min(W·R, W−O−H)⌋ 触发公式与实时参数', en: '5-bucket breakdown with live auto-compaction trigger formula inspection' },
      { zh: '揪出全局与单会话反复重读的 MCP / 工具红榜，主动压缩理由与实省 Token 全留痕', en: 'Pinpoints high-drag MCP & tool re-reads with auditable active compaction decisions' },
      { zh: '可选请求图片无感压缩（compact / balanced / quality），不改界面预览原图立省带宽', en: 'Opt-in model-bound image compression keeps UI previews untouched while slashing traffic' },
    ],
  },
  {
    index: '04',
    accent: '#38bdf8',
    solveAccent: '#34d399',
    tag: { zh: '切屏与额度焦虑', en: 'Context Switching & Quotas' },
    title: {
      zh: '多家 Coding Plan 各自为战，查花费和余量总打断编码心流',
      en: 'Scattered provider dashboards & short charts constantly break your flow',
    },
    desc: {
      zh: '智谱、Kimi、MiniMax、DeepSeek、OpenCode Go、百炼、Magpie 各自一套后台；写代码正顺手，想瞄一眼今日花费、日预算、5 小时窗口或跨周趋势，每次都要切出对话。',
      en: 'Checking balances across Zhipu, Kimi, MiniMax, DeepSeek, OpenCode Go, Bailian, and Magpie breaks focus — and 7-day bar charts hide multi-week rhythms.',
    },
    symptoms: [
      { zh: '四五个平台来回切屏查余量与 5h 重置', en: 'Tab-hopping across 5 provider consoles' },
      { zh: '只看几天柱图，看不出跨周冲刺与环比涨跌', en: 'Short bar charts hide multi-week Δ% trends' },
      { zh: '侧边对话与子代理开销容易被遗漏', en: 'Side-chat & subagent spend gets lost' },
    ],
    solutionTitle: { zh: '侧栏摘要 + 右栏停靠 + 19 家配额墙 + 52 周热力', en: 'Sidebar summary + right rail + 19 quotas + 52-week heatmap' },
    solutions: [
      { zh: '左侧栏底部常驻迷你摘要（悬停展开详情）+ 单会话用量一键停靠右侧栏边聊边看', en: 'Resident left-sidebar summary & one-click right-rail docking keep you in flow' },
      { zh: '19 家厂商额度与余额一屏聚合 + 阿里云百炼 / 火山方舟模板，独立子组件随时可关', en: '19 built-in adapters + Bailian/Ark templates in one instant-load grid (toggleable)' },
      { zh: '12–52 周活跃热力图（绿阶⇄琥珀阶）下钻 24h + 本周/上周/上月自然周期环比日均', en: '12–52 week heatmaps with 24h drill-down & natural-period KPI Δ% comparisons' },
    ],
  },
]

export const SOLUTION_BANNER = {
  label: { zh: '全链路本地闭环', en: 'FULL-CYCLE LOCAL LOOP' },
  text: {
    zh: '事前防踩坑（无缓存 / 峰谷 / 硬熔断） · 事中随手看（侧栏 / 底栏 / 右栏停靠） · 事后看清账（热力 / 环比 / 排费）',
    en: 'Before (Cold / Peak / Hard-block) · During (Sidebar / Pill / Right Rail) · After (Heatmap / Δ% / True Spend)',
  },
  tail: { zh: '看 20 张实机截图', en: 'Explore 20 Screenshots' },
} as const

export const DEMO = {
  autoplay: { zh: '自动演示中', en: 'Auto-playing' },
  paused: { zh: '已暂停 · 点击重播继续', en: 'Paused · click replay' },
  replay: { zh: '重播', en: 'Replay' },
} as const

export const PROVIDERS_COPY = {
  eyebrow: { zh: 'BUILT-IN QUOTA REGISTRY · 零盲探安全边界', en: 'BUILT-IN QUOTA REGISTRY · ZERO BLIND PROBING' },
  title: { zh: '19 家厂商配额与余额一屏聚合', en: '19 built-in provider quota & balance adapters' },
  desc: {
    zh: '套餐 5h/周/月窗口、账户余额、本地 Magpie 网关与自定义模板统一收口；中转适配器严格按显式路由匹配，绝不向未知公网发送你的 API Key。',
    en: 'Coding plans, account balances, local Magpie gateways, and custom templates in one view. Relay adapters match strictly by explicit route key — keys are never sent to unknown public hosts.',
  },
  filters: {
    all: { zh: '全部（19 + 扩展）', en: 'All (19 + Templates)' },
    plan: { zh: '套餐时间窗口', en: 'Plan Windows' },
    balance: { zh: '按量账户余额', en: 'Account Balances' },
    relay: { zh: '中转与本地网关', en: 'Relays & Gateways' },
  },
} as const

export const VIDEO = {
  eyebrow: { zh: 'BILIBILI SHOWCASE · 2K 60FPS 实录宣传片', en: 'BILIBILI SHOWCASE · 2K 60FPS WALKTHROUGHS' },
  title: { zh: '两支 2K 60fps 实机宣传片，去 B 站一镜看完', en: 'Two 2K 60fps walkthroughs on Bilibili' },
  desc: {
    zh: '全景实录带你 2 分钟摸清所有核心计费与体检能力，四连更合集深挖发前防掉缓存、52 周热力图与侧栏摘要。',
    en: 'Watch the 2-minute full feature tour or the 74-second release digest covering pre-send cache alerts, heatmaps, and sidebar summary.',
  },
  watchFull: { zh: '前往 B 站观看完整 2K 视频', en: 'Watch full 2K video on Bilibili' },
  chapters: { zh: '视频章节时间轴', en: 'Chapters' },
} as const

export const TRUST = {
  eyebrow: { zh: 'PRIVACY & BOUNDARIES · 安全与数据边界', en: 'PRIVACY & BOUNDARIES · BUILT FOR TRUST' },
  title: { zh: '所有账本留在你自己的硬盘，零遥测、零盲探、随时可关', en: 'Your ledger stays on your disk — zero telemetry, zero blind probing' },
  items: [
    {
      title: { zh: '纯本地 JSONL 存储', en: '100% Local Persistence' },
      desc: {
        zh: '全部用量账本落盘在 ~/.dsh/token-usage/，无任何遥测上传；卸载插件保留历史账本，随时可导出 6 份 UTF-8 BOM CSV。',
        en: 'All records stay in ~/.dsh/token-usage/ with zero telemetry. Uninstall preserves your ledger; export 6 CSV views anytime.',
      },
    },
    {
      title: { zh: '绝不向未知公网发 Key', en: 'Zero Blind Probing' },
      desc: {
        zh: 'Sub2API / New API 等中转严格按显式路由键匹配，Magpie 仅探测本机回环或显式路由，绝不拿着 API Key 试探未知域名。',
        en: 'Relay adapters match strictly by explicit route key and Magpie only probes loopback or named routes — keys never hit unknown hosts.',
      },
    },
    {
      title: { zh: '凭据仅驻留宿主进程', en: 'Host-Only Credentials' },
      desc: {
        zh: '百炼 / 火山方舟自定义模板的 RAM/IAM AK/SK 仅存在 DSH 宿主 credentials 中由后端签名换票，永远不会回传浏览器前端。',
        en: 'Custom template AK/SK secrets stay strictly in host credentials for server-side signing and are never echoed to the browser.',
      },
    },
    {
      title: { zh: '脱敏体检，不留源码原文', en: 'Redacted Context Audit' },
      desc: {
        zh: '上下文体检仅保存脱敏摘要与 Token 统计元数据，绝不落盘或展示你的系统提示词与工具输出代码正文。',
        en: 'Context health stores only redacted metadata and token counts — never raw system prompts or tool output bodies.',
      },
    },
    {
      title: { zh: '独立子组件一键可彻底关闭', en: 'Modular & Toggleable' },
      desc: {
        zh: '配额查询（token-usage-quota）、上下文体检与 Agent 查询工具均为独立模块，可在插件详情页随时一键停用。',
        en: 'Quota polling, Context Health, and the read-only Agent query tool are modular opt-in/toggleable components.',
      },
    },
  ],
} as const

export const LATEST_RELEASE = {
  eyebrow: { zh: 'AUTO-SYNCED CHANGELOG · 随仓库自动同步', en: 'AUTO-SYNCED CHANGELOG · ALWAYS UP TO DATE' },
  title: { zh: '最新版本更新摘要', en: 'Latest Release Highlights' },
  viewAll: { zh: '查看完整更新日志', en: 'View full changelog' },
} as const

export const INSTALL = {
  eyebrow: { zh: 'QUICK START · 5 秒装好', en: 'QUICK START · READY IN 5 SECONDS' },
  title: { zh: '一行命令装好，老用户看板顶栏两步直升', en: 'Install in one command, self-update in two clicks' },
  desc: {
    zh: '首次启动自动回填既有历史会话账单，无需手动配置',
    en: 'Automatically backfills existing session history on first startup',
  },
  copy: { zh: '复制', en: 'Copy' },
  copied: { zh: '已复制', en: 'Copied' },
  tabs: {
    cli: { zh: 'CLI 一行安装', en: 'CLI Install' },
    update: { zh: '插件内 / CLI 更新', en: 'Update' },
    alpha: { zh: 'Alpha 抢先体验', en: 'Alpha Channel' },
  },
  updateText: {
    zh: '老用户直接在看板顶栏点击「更新徽章」即可两步直升最新版；也可以在终端运行下方更新命令：',
    en: 'Existing users can click the top-bar Update Badge in the dashboard for a two-step upgrade, or run:',
  },
  alphaText: {
    zh: '想提前体验尚未正式发版的新特性，可切到 @alpha 通道（切换后重启 DSH 生效，随时可切回 @latest）：',
    en: 'Try upcoming features early via the @alpha channel (restart DSH after switching; revert to @latest anytime):',
  },
  openReleases: { zh: '前往 GitHub Releases', en: 'Open GitHub Releases' },
  badges: [
    { zh: '纯本地存储 · 零遥测', en: '100% Local · Zero Telemetry' },
    { zh: 'Gitee + GitHub 双源定价', en: 'Dual-Mirror Cloud Pricing' },
    { zh: `内置 ${SITE_META.modelCount} 模型离线种子`, en: `${SITE_META.modelCount} Bundled Offline Rates` },
    { zh: '配额组件一键可关', en: 'Quota Component Toggleable' },
  ],
} as const

export const SHOWCASE = {
  eyebrow: { zh: 'LIVE SCREENSHOTS · 20 张实机截图', en: 'LIVE SCREENSHOTS · 20 REAL CAPTURES' },
  title: { zh: '零修饰实机画面，所见即所得', en: 'Real plugin UI — what you see is what runs' },
  desc: {
    zh: '全部直出自仓库既有双语文档高清图与近期 2K 重点特性实机图（脱敏演示数据集）。点击任意大图进入专业灯箱，支持中/英文截图对比、1:1 缩放与键盘 ← / → 切换。',
    en: 'Sourced directly from repo documentation shots and recent 2K captures. Click any frame for lightbox view with ZH/EN comparison, 1:1 zoom, and keyboard navigation.',
  },
  videoBarTitle: { zh: '想看完整动态交互与一镜到底演示？', en: 'Want to see every live interaction in motion?' },
  videoBarDesc: {
    zh: 'B 站已上线 2K 60fps 全景宣传片与四连更合集视频，保留原汁原味微交互与实测数据。',
    en: 'Watch our 2K 60fps Launch PV and 4-Release Digest on Bilibili.',
  },
  watchPv: { zh: '全景宣传片', en: 'Launch PV' },
  watchDigest: { zh: '四连更合集', en: '4-Release Digest' },
  viewFull: { zh: '点击放大查看', en: 'Inspect full size' },
  ctaTitle: { zh: '装完立刻回填你的历史 Token 账单', en: 'Install now and backfill your history automatically' },
  filters: {
    all: { zh: '全部实机', en: 'All' },
    highlights: { zh: '重点新特性', en: 'Highlights' },
    dashboard: { zh: '全景看板与设置', en: 'Dashboard' },
    billing: { zh: '峰谷与云端定价', en: 'Peak & Pricing' },
    session: { zh: '会话与上下文体检', en: 'Session & Context' },
    quota: { zh: '多厂商配额', en: 'Quotas' },
    share: { zh: '晒单与年报', en: 'Share & Annual' },
  } as Record<ShowcaseCategory, CopyText>,
  lightbox: {
    compare: { zh: '切换中英文截图', en: 'Switch shot language' },
    zoomIn: { zh: '1:1 放大 (Z)', en: 'Zoom 1:1 (Z)' },
    zoomOut: { zh: '适应屏幕 (Z)', en: 'Fit screen (Z)' },
    close: { zh: '关闭 (Esc)', en: 'Close (Esc)' },
    prev: { zh: '上一张 (←)', en: 'Previous (←)' },
    next: { zh: '下一张 (→)', en: 'Next (→)' },
  },
} as const

export const CHANGELOG = {
  eyebrow: { zh: 'RELEASE HISTORY · 自动同步自 CHANGELOG.md', en: 'RELEASE HISTORY · SYNCED FROM CHANGELOG.md' },
  releasesUnit: { zh: '个已发布版本', en: 'releases' },
  title: { zh: '完整更新日志', en: 'Full Changelog' },
  desc: {
    zh: '每次推送正式版本 tag 发版（或手动触发工作流）时，本页自动重新解析根目录 CHANGELOG.md 并同步发布，无需手工搬运。',
    en: 'Automatically rebuilt from root CHANGELOG.md on every stable release tag (or manual workflow run).',
  },
  searchPlaceholder: { zh: '搜索版本号、日期或关键词（如 缓存 / 热力图 / 0.4）…', en: 'Search version, date, or keyword…' },
  versions: { zh: '版本目录', en: 'Versions' },
  latest: { zh: '最新', en: 'Latest' },
  empty: { zh: '没有匹配的版本条目，试试换个关键词。', en: 'No matching changelog entries found.' },
  clearSearch: { zh: '清空搜索', en: 'Clear search' },
  ctaTitle: { zh: '一行命令更新到最新版', en: 'Update to the latest version' },
  enNote: 'Note: Release notes are authored in Simplified Chinese in root CHANGELOG.md and synced automatically here.',
} as const

export const FOOTER = {
  tagline: {
    zh: '把 DSH 里每一笔 Token 与费用算清 · 从记清账单，到防患于未然',
    en: 'Account for every token and cost in DeepSeek Harness — from clear ledgers to proactive protection',
  },
  license: { zh: 'MIT 开源免费', en: 'MIT License' },
  builtFor: { zh: '为 DeepSeek Harness (dsh) 打造', en: 'Built for DeepSeek Harness (dsh)' },
} as const
