/**
 * Deterministic golden demo dataset generator for README bilingual screenshots.
 *
 * Self-contained (zero external imports) so it can both run in Node for sanity
 * checks and be serialized verbatim into `scripts/capture-readme-shots.mjs`'s
 * browser fetch interceptor. Every aggregate (`total`, `byDay`, `byHour`,
 * `byModel`, `byProvider`, `projectRows`, `sessionRows`, `peakBreakdown`,
 * `requestSeries`, `requestSequence`) is derived from one shared ledger so
 * numbers reconcile across every card, chart, and popover.
 *
 * @module scripts/demo-fixture
 */

import demoAnnualReport from './demo-annual-report.json' with { type: 'json' }

export const DEMO_ANCHOR_DAY = '2026-12-04' // Friday (Beijing UTC+8), ordinary workday
export const DEMO_FROZEN_NOW_ISO = '2026-12-04T10:42:00+08:00'

/**
 * Build a complete browser-injectable responder factory function source.
 * Calling `window.__dshCreateDemoResponder(hostSessionId)` inside the page
 * returns `{ handleStats(url), handlePricing(), anchorDay, frozenNowMs }`.
 */
export function buildDemoResponderSource() {
  return `function createDemoResponder(hostSessionId) {
    const ANCHOR_DAY = ${JSON.stringify(DEMO_ANCHOR_DAY)};
    const FROZEN_NOW_MS = Date.parse(${JSON.stringify(DEMO_FROZEN_NOW_ISO)});
    const DEMO_ANNUAL_REPORT = ${JSON.stringify(demoAnnualReport)};
    const SESSION_ID = hostSessionId || 'demo-deepseek-peak-session';

    // Beijing (UTC+8) weekday peak schedule for DeepSeek V4 family (2x off-peak base)
    const DS_OFF_DAYS_2026_2027 = [
      '2026-01-01', '2026-01-02', '2026-01-03',
      '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
      '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
      '2026-04-04', '2026-04-05', '2026-04-06',
      '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
      '2026-06-19', '2026-06-20', '2026-06-21',
      '2026-09-25', '2026-09-26', '2026-09-27',
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
      '2027-01-01', '2027-01-02', '2027-01-03',
      '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09',
      '2027-02-10', '2027-02-11', '2027-02-12', '2027-02-13',
      '2027-04-03', '2027-04-04', '2027-04-05',
      '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
      '2027-06-09', '2027-09-15',
      '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
    ];

    const DS_FLASH_SLOTS = [{
      label: '工作日高峰时段',
      calendar: 'cn-holidays',
      daysOfWeek: [1, 2, 3, 4, 5],
      offDays: DS_OFF_DAYS_2026_2027,
      windows: [
        { startMinute: 540, endMinute: 720 },
        { startMinute: 840, endMinute: 1080 },
      ],
      rates: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.04, cacheWritePerMillion: 0 },
    }];

    const DS_PRO_SLOTS = [{
      label: '工作日高峰时段',
      calendar: 'cn-holidays',
      daysOfWeek: [1, 2, 3, 4, 5],
      offDays: DS_OFF_DAYS_2026_2027,
      windows: [
        { startMinute: 540, endMinute: 720 },
        { startMinute: 840, endMinute: 1080 },
      ],
      rates: { inputPerMillion: 9, outputPerMillion: 27, cacheReadPerMillion: 0.3, cacheWritePerMillion: 0 },
    }];

    const MODEL_RATES = {
      'deepseek-v4.1-flash': {
        base: { inputPerMillion: 1, outputPerMillion: 4, cacheReadPerMillion: 0.02, cacheWritePerMillion: 0 },
        dailySlots: DS_FLASH_SLOTS,
      },
      'deepseek-v4-pro': {
        base: { inputPerMillion: 4.5, outputPerMillion: 13.5, cacheReadPerMillion: 0.15, cacheWritePerMillion: 0 },
        dailySlots: DS_PRO_SLOTS,
      },
      'glm-5.4': {
        base: { inputPerMillion: 4, outputPerMillion: 18, cacheReadPerMillion: 0.8, cacheWritePerMillion: 0 },
      },
      'MiniMax-M4': {
        base: { inputPerMillion: 2.1, outputPerMillion: 8.4, cacheReadPerMillion: 0.21, cacheWritePerMillion: 0 },
      },
    };

    const PROVIDER_NAMES = {
      deepseek: 'DeepSeek',
      magpie: 'Magpie',
      zhipu: 'Zhipu GLM',
      moonshot: 'Moonshot Kimi',
      mimo: 'Xiaomi MiMo',
    };

    const AVAILABLE_PROVIDERS = [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'zhipu', name: 'Zhipu GLM' },
      { id: 'magpie', name: 'Magpie' },
      { id: 'moonshot', name: 'Moonshot Kimi' },
      { id: 'mimo', name: 'Xiaomi MiMo' },
    ];

    const PROVIDER_COST_MULTIPLIERS = {
      magpie: 0.5,
    };

    function bjDayShift(dayKey, deltaDays) {
      const baseMs = Date.parse(dayKey + 'T12:00:00+08:00') + deltaDays * 86400000;
      const d = new Date(baseMs + 8 * 3600000);
      return d.toISOString().slice(0, 10);
    }

    function bjWeekdayOf(dayKey) {
      const dow = new Date(dayKey + 'T12:00:00+08:00').getUTCDay();
      return dow === 0 ? 7 : dow;
    }

    function isPeakMoment(epochMs, model) {
      const slots = MODEL_RATES[model]?.dailySlots;
      if (!slots || slots.length === 0) return false;
      const bj = new Date(epochMs + 8 * 3600000);
      const dayKey = bj.toISOString().slice(0, 10);
      const dow = bj.getUTCDay();
      const weekday = dow === 0 ? 7 : dow;
      const minute = bj.getUTCHours() * 60 + bj.getUTCMinutes();
      for (const slot of slots) {
        if (slot.offDays && slot.offDays.includes(dayKey)) continue;
        if (slot.daysOfWeek && !slot.daysOfWeek.includes(weekday)) continue;
        for (const w of slot.windows) {
          if (w.startMinute <= minute && minute < w.endMinute) return true;
        }
      }
      return false;
    }

    function calcCost(totals, model, isPeak) {
      const rule = MODEL_RATES[model];
      if (!rule) return { cost: 0, offPeakCost: 0 };
      const base = rule.base;
      const offPeakCost = (
        (totals.inputTokens || 0) * base.inputPerMillion +
        (totals.outputTokens || 0) * base.outputPerMillion +
        (totals.cacheReadTokens || 0) * (base.cacheReadPerMillion ?? base.inputPerMillion) +
        (totals.cacheWriteTokens || 0) * (base.cacheWritePerMillion ?? base.inputPerMillion)
      ) / 1e6;
      if (!isPeak || !rule.dailySlots?.[0]) {
        return { cost: offPeakCost, offPeakCost };
      }
      const peakRates = rule.dailySlots[0].rates;
      const cost = (
        (totals.inputTokens || 0) * peakRates.inputPerMillion +
        (totals.outputTokens || 0) * peakRates.outputPerMillion +
        (totals.cacheReadTokens || 0) * (peakRates.cacheReadPerMillion ?? peakRates.inputPerMillion) +
        (totals.cacheWriteTokens || 0) * (peakRates.cacheWritePerMillion ?? peakRates.inputPerMillion)
      ) / 1e6;
      return { cost, offPeakCost };
    }

    function emptyTotals() {
      return {
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        failures: 0,
        compactions: 0,
      };
    }

    function addTotals(dst, src) {
      dst.requests += src.requests || 0;
      dst.inputTokens += src.inputTokens || 0;
      dst.outputTokens += src.outputTokens || 0;
      dst.cacheReadTokens += src.cacheReadTokens || 0;
      dst.cacheWriteTokens += src.cacheWriteTokens || 0;
      dst.failures = (dst.failures || 0) + (src.failures || 0);
      dst.compactions = (dst.compactions || 0) + (src.compactions || 0);
      if (src.failuresByCode) {
        dst.failuresByCode = dst.failuresByCode || {};
        for (const [k, v] of Object.entries(src.failuresByCode)) {
          dst.failuresByCode[k] = (dst.failuresByCode[k] || 0) + v;
        }
      }
    }

    // -----------------------------------------------------------------------
    // 1. Golden single-session ledger (Friday 2026-12-04 08:40 -> 15:18 UTC+8)
    //    Spans pre-peak (08:40-08:58), morning peak (09:03-11:57),
    //    midday off-peak (12:04-13:58), and afternoon peak (14:04-15:18),
    //    with ~52% peak cost share, 3 dual-color boundary bars (20m bins
    //    starting 08:30: 08:50..09:10, 11:50..12:10, 13:50..14:10), a
    //    compaction break at 12:18, and 2 auxiliary title/review calls.
    // -----------------------------------------------------------------------
    const rawSessionCalls = [];
    const scheduleSpec = [
      // Pre-peak warm-up (off-peak, green bars; 08:52+08:57 share 08:50-09:10 bin with 09:04 peak)
      ['08:40', 'deepseek-v4.1-flash', 'deepseek', 22400, 1680, 74000, 0, 1450, 10200, 142],
      ['08:45', 'deepseek-v4.1-flash', 'deepseek', 18600, 1940, 148000, 0, 1280, 11800, 151],
      ['08:52', 'deepseek-v4-pro', 'deepseek', 24800, 4280, 212000, 0, 2410, 28400, 96],
      ['08:57', 'deepseek-v4.1-flash', 'deepseek', 14200, 1820, 268000, 0, 1210, 10600, 154],
      // Morning peak 09:00-12:00 (amber peak bars)
      ['09:04', 'deepseek-v4.1-flash', 'deepseek', 12400, 1780, 326000, 0, 1320, 12600, 149],
      ['09:14', 'deepseek-v4.1-flash', 'deepseek', 10800, 1920, 384000, 0, 1410, 13900, 146],
      ['09:24', 'deepseek-v4.1-flash', 'deepseek', 13200, 2140, 442000, 0, 1380, 15200, 152],
      ['09:35', 'deepseek-v4-pro', 'deepseek', 14600, 3120, 502000, 0, 2650, 27800, 94],
      ['09:47', 'deepseek-v4.1-flash', 'deepseek', 11200, 1960, 564000, 0, 1340, 14100, 153],
      ['09:58', 'deepseek-v4.1-flash', 'deepseek', 13400, 2240, 628000, 0, 1490, 16300, 148],
      ['10:09', 'deepseek-v4.1-flash', 'deepseek', 11800, 1840, 694000, 0, 1260, 13400, 156],
      ['10:21', 'deepseek-v4.1-flash', 'deepseek', 10400, 2050, 758000, 0, 1310, 14800, 151],
      ['10:33', 'deepseek-v4.1-flash', 'deepseek', 14200, 2320, 822000, 0, 1540, 17100, 144],
      ['10:44', 'deepseek-v4.1-flash', 'deepseek', 11600, 1860, 886000, 0, 1390, 12800, 155],
      ['10:56', 'deepseek-v4-pro', 'deepseek', 15800, 3360, 948000, 0, 2720, 29500, 98],
      ['11:08', 'deepseek-v4.1-flash', 'deepseek', 12200, 1980, 1016000, 0, 1320, 14200, 152],
      ['11:19', 'deepseek-v4.1-flash', 'deepseek', 10800, 2120, 1082000, 0, 1290, 15100, 157],
      ['11:31', 'deepseek-v4.1-flash', 'deepseek', 13600, 2240, 1146000, 0, 1440, 16600, 149],
      ['11:42', 'deepseek-v4.1-flash', 'deepseek', 11400, 1890, 1212000, 0, 1350, 13900, 154],
      ['11:54', 'deepseek-v4.1-flash', 'deepseek', 12800, 2040, 1278000, 0, 1380, 15400, 151],
      ['11:58', 'deepseek-v4.1-flash', 'deepseek', 10900, 1720, 1344000, 0, 1270, 12100, 160],
      // Midday off-peak 12:00-14:00 (12:04 shares 11:50-12:10 bin with 11:54+11:58 -> dual bar!)
      ['12:04', 'deepseek-v4-pro', 'deepseek', 26400, 4820, 1408000, 0, 2480, 31200, 97],
      ['12:12', 'deepseek-v4.1-flash', 'deepseek', 21600, 2840, 1472000, 0, 1420, 16900, 148],
      ['12:18', 'deepseek-v4.1-flash', 'deepseek', 42800, 3680, 1512000, 0, 1890, 21400, 162, { kind: 'compaction' }],
      ['12:25', 'deepseek-v4.1-flash', 'deepseek', 26200, 2550, 248000, 0, 1510, 15100, 149],
      ['12:34', 'deepseek-v4.1-flash', 'deepseek', 18400, 2920, 326000, 0, 1280, 14800, 157],
      ['12:43', 'deepseek-v4-pro', 'deepseek', 28200, 4940, 404000, 0, 2580, 29900, 99],
      ['12:53', 'deepseek-v4.1-flash', 'deepseek', 19600, 2870, 482000, 0, 1240, 14200, 161],
      ['13:03', 'deepseek-v4-pro', 'deepseek', 24600, 4640, 562000, 0, 2420, 27100, 102],
      ['13:14', 'deepseek-v4.1-flash', 'deepseek', 21800, 3050, 642000, 0, 1330, 15400, 154],
      ['13:24', 'deepseek-v4.1-flash', 'deepseek', 24200, 3280, 724000, 0, 1460, 17800, 149],
      ['13:34', 'deepseek-v4-pro', 'deepseek', 26400, 4840, 806000, 0, 2510, 28600, 100],
      ['13:43', 'deepseek-v4.1-flash', 'deepseek', 22600, 3120, 882000, 0, 1350, 15900, 153],
      ['13:52', 'deepseek-v4.1-flash', 'deepseek', 23400, 3290, 956000, 0, 1410, 16400, 150],
      ['13:57', 'deepseek-v4-pro', 'deepseek', 22200, 4260, 1028000, 0, 2390, 26800, 101],
      // Afternoon peak 14:00-15:18 (14:04+14:08 share 13:50-14:10 bin with 13:52+13:57 -> dual bar!)
      ['14:04', 'deepseek-v4.1-flash', 'deepseek', 12800, 2180, 1094000, 0, 1380, 15600, 151],
      ['14:08', 'deepseek-v4.1-flash', 'deepseek', 14600, 2460, 1158000, 0, 1450, 17400, 147],
      ['14:18', 'deepseek-v4-pro', 'deepseek', 14400, 2990, 1218000, 0, 2610, 25600, 97],
      ['14:27', 'deepseek-v4.1-flash', 'deepseek', 11800, 1950, 1284000, 0, 1310, 13900, 156],
      ['14:35', 'deepseek-v4.1-flash', 'deepseek', 13200, 2180, 1348000, 0, 1440, 16900, 149],
      ['14:43', 'deepseek-v4.1-flash', 'deepseek', 10900, 2040, 1412000, 0, 1330, 14300, 155],
      ['14:51', 'deepseek-v4.1-flash', 'deepseek', 13700, 2260, 1476000, 0, 1420, 15900, 152],
      ['14:59', 'deepseek-v4.1-flash', 'deepseek', 11400, 1910, 1534000, 0, 1280, 13600, 158],
      ['15:06', 'deepseek-v4.1-flash', 'deepseek', 12900, 2140, 1592000, 0, 1360, 15100, 153],
      ['15:12', 'deepseek-v4-pro', 'deepseek', 13800, 2790, 1648000, 0, 2480, 24200, 100],
      ['15:18', 'deepseek-v4.1-flash', 'deepseek', 10800, 1720, 1698000, 0, 1220, 11800, 164],
    ];

    // Two auxiliary bypass calls folded into baseline diamond markers in main-only mode
    const auxSpec = [
      ['08:48', 'deepseek-v4.1-flash', 'deepseek', 1420, 48, 0, 0, 420, 950, 118, { kind: 'aux', auxKind: 'session-title' }],
      ['14:38', 'deepseek-v4.1-flash', 'deepseek', 2280, 196, 12800, 0, 680, 2400, 126, { kind: 'aux', auxKind: 'auto-review' }],
    ];

    const allSpecs = [...scheduleSpec, ...auxSpec].map((item, idx) => {
      const [hhmm, model, provider, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, ttftMs, latencyMs, speed, meta] = item;
      const epochMs = Date.parse(ANCHOR_DAY + 'T' + hhmm + ':00+08:00');
      const isPeak = isPeakMoment(epochMs, model);
      const totals = {
        requests: 1,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        failures: 0,
        compactions: meta?.kind === 'compaction' ? 1 : 0,
      };
      const { cost, offPeakCost } = calcCost(totals, model, isPeak);
      return {
        idx,
        epochMs,
        hhmm,
        model,
        provider,
        totals,
        cost,
        offPeakCost,
        saving: Math.max(0, cost - offPeakCost),
        isPeak,
        ttftMs,
        latencyMs,
        speed,
        kind: meta?.kind || 'request',
        auxKind: meta?.auxKind,
      };
    }).sort((a, b) => a.epochMs - b.epochMs);

    function buildSessionPayload(scope, fields) {
      const calls = allSpecs;
      const total = emptyTotals();
      const byModelMap = new Map();
      const byProviderMap = new Map();
      let totalCost = 0;
      let peakCost = 0;
      let offPeakCost = 0;
      let peakRequests = 0;
      let peakTokens = 0;
      let offPeakSaving = 0;
      let auxCount = 0;
      let auxTokens = 0;
      let auxCost = 0;
      const auxByKind = new Map();

      let ttftMsSum = 0;
      let ttftSteps = 0;
      let decodeMsSum = 0;
      let decodeTokensSum = 0;

      for (const c of calls) {
        addTotals(total, c.totals);
        totalCost += c.cost;
        if (c.isPeak) {
          peakCost += c.cost;
          peakRequests += 1;
          peakTokens += c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
          offPeakSaving += c.saving;
        } else {
          offPeakCost += c.cost;
        }

        if (!byModelMap.has(c.model)) {
          byModelMap.set(c.model, { model: c.model, totals: emptyTotals(), cost: 0, _latSum: 0, _latCnt: 0, _ttftSum: 0, _tpsSum: 0, _samples: 0 });
        }
        const mRow = byModelMap.get(c.model);
        addTotals(mRow.totals, c.totals);
        mRow.cost += c.cost;
        mRow._latSum += c.latencyMs;
        mRow._latCnt += 1;
        mRow._ttftSum += c.ttftMs;
        mRow._tpsSum += c.speed;
        mRow._samples += 1;

        if (!byProviderMap.has(c.provider)) {
          byProviderMap.set(c.provider, { provider: c.provider, totals: emptyTotals(), cost: 0 });
        }
        const pRow = byProviderMap.get(c.provider);
        addTotals(pRow.totals, c.totals);
        pRow.cost += c.cost;

        if (c.kind === 'aux' && c.auxKind) {
          auxCount += 1;
          const tSum = c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
          auxTokens += tSum;
          auxCost += c.cost;
          if (!auxByKind.has(c.auxKind)) {
            auxByKind.set(c.auxKind, { kind: c.auxKind, totals: emptyTotals(), cost: 0, byModel: new Map() });
          }
          const kRow = auxByKind.get(c.auxKind);
          addTotals(kRow.totals, c.totals);
          kRow.cost += c.cost;
          if (!kRow.byModel.has(c.model)) {
            kRow.byModel.set(c.model, { model: c.model, totals: emptyTotals(), cost: 0 });
          }
          const km = kRow.byModel.get(c.model);
          addTotals(km.totals, c.totals);
          km.cost += c.cost;
        } else {
          ttftMsSum += c.ttftMs;
          ttftSteps += 1;
          decodeTokensSum += c.totals.outputTokens;
          decodeMsSum += Math.round((c.totals.outputTokens / c.speed) * 1000);
        }
      }

      const byModel = [...byModelMap.values()].map(r => ({
        model: r.model,
        totals: r.totals,
        cost: r.cost,
        perf: {
          tokensPerSec: r._tpsSum / r._samples,
          firstTokenMs: r._ttftSum / r._samples,
          latencyMs: r._latSum / r._latCnt,
          timedRequests: r._latCnt,
          samples: r._samples,
        },
      }));
      const byProvider = [...byProviderMap.values()];

      // Keep tree & session counts reconciled when subagents list is empty in the demo shell
      const subagentExtras = null;

      if (subagentExtras) {
        addTotals(total, subagentExtras);
        totalCost += subagentExtras.cost;
        peakCost += subagentExtras.peakCost;
        offPeakCost += subagentExtras.offPeakCost;
        peakRequests += subagentExtras.peakRequests;
        peakTokens += subagentExtras.peakTokens;
        offPeakSaving += subagentExtras.offPeakSaving;
        addTotals(byModel[0].totals, subagentExtras);
        byModel[0].cost += subagentExtras.cost;
        addTotals(byProvider[0].totals, subagentExtras);
        byProvider[0].cost += subagentExtras.cost;
      }

      const peakBreakdown = { peakCost, offPeakCost, peakRequests, peakTokens, offPeakSaving };
      const peakSchedule = {
        model: 'deepseek-v4.1-flash',
        base: MODEL_RATES['deepseek-v4.1-flash'].base,
        slots: DS_FLASH_SLOTS,
      };

      const basePayload = {
        scope: 'session',
        sessionIds: [SESSION_ID],
        feedVersion: 153,
        costState: 'ready',
        modelResolutions: [],
        dataDir: '~/.dsh/token-usage',
        currency: 'CNY',
        usdExchangeRate: 7.2,
        providerNames: PROVIDER_NAMES,
        providerCostMultipliers: PROVIDER_COST_MULTIPLIERS,
        total,
        totalCost,
        peakBreakdown,
        peakSchedule,
        unpricedModels: [],
        pricing: MODEL_RATES,
        byDay: [{ day: ANCHOR_DAY, totals: { ...total }, cost: totalCost, peakCost }],
        byHour: [],
        byModel,
        byProvider,
        aux: {
          total: auxByKind.size > 0
            ? [...auxByKind.values()].reduce((acc, k) => { addTotals(acc, k.totals); return acc; }, emptyTotals())
            : emptyTotals(),
          cost: auxCost,
          byKind: [...auxByKind.values()].map(k => ({
            auxKind: k.kind,
            totals: k.totals,
            cost: k.cost,
            byModel: [...k.byModel.values()],
          })),
        },
        web: { calls: 0, failures: 0, byTool: [] },
        recent: [],
        budget: DEMO_BUDGET,
      };

      // Time-bucketed requestSeries (20-min bins starting 08:30:
      // bins 08:50-09:10, 11:50-12:10, and 13:50-14:10 span peak/off-peak transitions -> 3 dual-color bars!)
      const BIN_MS = 20 * 60 * 1000;
      const dayStartMs = Date.parse(ANCHOR_DAY + 'T08:30:00+08:00');
      function buildSeries(includeAux) {
        const bins = new Map();
        const foldedAux = new Map();
        const mainCalls = calls.filter(c => c.kind !== 'aux');
        for (const c of calls) {
          if (!includeAux && c.kind === 'aux') {
            // Attach onto nearest main call bucket for diamond marker
            let nearest = mainCalls[0];
            let bestDist = Infinity;
            for (const m of mainCalls) {
              const d = Math.abs(m.epochMs - c.epochMs);
              if (d < bestDist) { bestDist = d; nearest = m; }
            }
            const binStart = dayStartMs + Math.floor((nearest.epochMs - dayStartMs) / BIN_MS) * BIN_MS;
            if (!foldedAux.has(binStart)) foldedAux.set(binStart, new Map());
            const m = foldedAux.get(binStart);
            if (!m.has(c.auxKind)) m.set(c.auxKind, { kind: c.auxKind, count: 0, tokens: 0, cost: 0 });
            const item = m.get(c.auxKind);
            item.count += 1;
            item.tokens += c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
            item.cost += c.cost;
            continue;
          }
          const binStart = dayStartMs + Math.floor((c.epochMs - dayStartMs) / BIN_MS) * BIN_MS;
          if (!bins.has(binStart)) {
            bins.set(binStart, {
              time: binStart,
              end: binStart + BIN_MS,
              count: 0,
              tokens: 0,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              cost: 0,
              peakCost: 0,
              compactions: 0,
              models: new Set(),
              allAux: true,
              allPeak: true,
            });
          }
          const b = bins.get(binStart);
          b.count += 1;
          const tk = c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
          b.tokens += tk;
          b.inputTokens += c.totals.inputTokens;
          b.outputTokens += c.totals.outputTokens;
          b.cacheReadTokens += c.totals.cacheReadTokens;
          b.cacheWriteTokens += c.totals.cacheWriteTokens;
          b.cost += c.cost;
          if (c.isPeak) b.peakCost += c.cost;
          else b.allPeak = false;
          b.compactions += c.totals.compactions || 0;
          b.models.add(c.model);
          if (c.kind !== 'aux') b.allAux = false;
        }
        return [...bins.values()].sort((a, b) => a.time - b.time).map(b => {
          const auxMap = foldedAux.get(b.time);
          const pt = {
            time: b.time,
            end: b.end,
            count: b.count,
            tokens: b.tokens,
            inputTokens: b.inputTokens,
            outputTokens: b.outputTokens,
            cacheReadTokens: b.cacheReadTokens,
            cacheWriteTokens: b.cacheWriteTokens,
            cost: b.cost,
            ...(b.peakCost > 0 ? { peakCost: b.peakCost } : {}),
            ...(b.allPeak && b.peakCost > 0 ? { peak: true } : {}),
            ...(b.compactions > 0 ? { compactions: b.compactions } : {}),
            models: [...b.models],
            ...(b.allAux ? { isAux: true } : {}),
            ...(auxMap ? { auxDetails: [...auxMap.values()] } : {}),
          };
          return pt;
        });
      }

      function buildSequence(includeAux) {
        const list = includeAux ? calls : calls.filter(c => c.kind !== 'aux');
        const auxCalls = calls.filter(c => c.kind === 'aux');
        return list.map((c, index) => {
          const tk = c.totals.inputTokens + c.totals.outputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
          let auxDetails;
          if (!includeAux) {
            const matched = [];
            for (const ax of auxCalls) {
              // Fold aux onto its immediately preceding main call
              const mainIdx = calls.filter(x => x.kind !== 'aux' && x.epochMs <= ax.epochMs).length - 1;
              if (Math.max(0, mainIdx) === index) {
                matched.push({
                  kind: ax.auxKind,
                  count: 1,
                  tokens: ax.totals.inputTokens + ax.totals.outputTokens + ax.totals.cacheReadTokens + ax.totals.cacheWriteTokens,
                  cost: ax.cost,
                });
              }
            }
            if (matched.length > 0) auxDetails = matched;
          }
          return {
            time: c.epochMs,
            tokens: tk,
            inputTokens: c.totals.inputTokens,
            outputTokens: c.totals.outputTokens,
            cacheReadTokens: c.totals.cacheReadTokens,
            cacheWriteTokens: c.totals.cacheWriteTokens,
            cost: c.cost,
            ...(c.isPeak ? { peakCost: c.cost, peak: true } : {}),
            ...(c.totals.compactions > 0 ? { compactions: c.totals.compactions } : {}),
            models: [c.model],
            ...(c.kind === 'aux' ? { isAux: true, auxKind: c.auxKind } : {}),
            ...(auxDetails ? { auxDetails } : {}),
          };
        });
      }

      const requestSeries = buildSeries(true);
      const mainRequestSeries = buildSeries(false);
      const requestSequence = buildSequence(true);
      const mainRequestSequence = buildSequence(false);

      if (fields === 'chip') {
        return { ...basePayload, requestSeries };
      }

      // Request pool: newest first (up to 20)
      const recentDesc = [...calls].reverse().slice(0, 20).map((c, idx) => {
        const promptDenom = c.totals.inputTokens + c.totals.cacheReadTokens + c.totals.cacheWriteTokens;
        const rate = promptDenom > 0 ? c.totals.cacheReadTokens / promptDenom : 0;
        return {
          id: 'demo-req-' + c.idx,
          durableRequestId: 'dur-' + c.idx,
          sessionId: SESSION_ID,
          state: 'completed',
          kind: c.kind,
          ...(c.auxKind ? { auxKind: c.auxKind } : {}),
          modelId: c.model,
          requestedModel: c.model,
          responseModel: c.model,
          startedAt: c.epochMs - c.latencyMs,
          settledAt: c.epochMs,
          orderAt: c.epochMs,
          orderBasis: 'start',
          inputTokens: c.totals.inputTokens,
          outputTokens: c.totals.outputTokens,
          cacheReadTokens: c.totals.cacheReadTokens,
          cacheWriteTokens: c.totals.cacheWriteTokens,
          latencyMs: c.latencyMs,
          firstTokenLatencyMs: c.ttftMs,
          speed: c.speed,
          cost: c.cost,
          ...(c.isPeak ? { peak: true, peakMultiplier: 2 } : {}),
          pricingStatus: 'priced',
          cache: c.kind === 'compaction'
            ? { eligibility: 'ineligible', band: 'excluded', reason: 'compaction' }
            : c.kind === 'aux'
              ? { eligibility: 'ineligible', band: 'excluded', reason: 'auxiliary' }
              : idx === calls.length - 1
                ? { rate, eligibility: 'ineligible', band: 'excluded', reason: 'cold-start' }
                : { rate, eligibility: 'eligible', band: 'normal' },
        };
      });

      const compactionCall = calls.find(c => c.kind === 'compaction');
      const compactionCost = compactionCall ? compactionCall.cost : 0.12;
      const cacheReadUnitPerM = 0.02;
      const droppedTokens = 1_264_000;
      const subsequentTurns = 24;
      const netSavings = (droppedTokens * subsequentTurns * cacheReadUnitPerM) / 1e6 - compactionCost;

      const contextHealth = {
        sessionId: SESSION_ID,
        computedAt: calls[calls.length - 1].epochMs,
        lastSeq: 108,
        isStreamingStale: false,
        currency: 'CNY',
        pricingReliable: true,
        level: 'ok',
        materialityGateApplied: false,
        triggerReason: 'healthy',
        composition: {
          source: 'official-projection',
          contextWindow: 1_000_000,
          activeTokens: 174_000,
          compactionTriggerTokens: 800_000,
          compactionThresholdRatio: 0.8,
          compactionHeadroomTokens: 65_536,
          outputReserveTokens: 131_072,
          buckets: {
            systemAndToolsDefTokens: 28_000,
            systemPromptTokens: 12_000,
            toolsDefTokens: 16_000,
            conversationAndInjectedTokens: 24_000,
            activeReasoningTokens: 46_000,
            toolCallsAndResultsTokens: 76_000,
          },
          breakdown: {
            staticBasis: 'official-projection',
            fixed: {
              system: {
                tokens: 12_000,
                skillCatalogTokens: 2_400,
                sectionCount: 4,
                sections: [
                  { label: 'core-identity', tokens: 4_200 },
                  { label: 'tool-guidelines', tokens: 3_400 },
                  { label: 'skill-catalog', tokens: 2_400 },
                  { label: 'workspace-rules', tokens: 2_000 },
                ],
              },
              tools: {
                tokens: 16_000,
                totalCount: 14,
                groups: [
                  {
                    id: 'builtin',
                    kind: 'builtin',
                    count: 8,
                    tokens: 8_800,
                    tools: [
                      { label: 'run_command', tokens: 2_200 },
                      { label: 'read_file', tokens: 1_600 },
                      { label: 'replace_file_content', tokens: 1_400 },
                      { label: 'write_to_file', tokens: 1_100 },
                      { label: 'grep_search', tokens: 850 },
                      { label: 'find_by_name', tokens: 650 },
                      { label: 'list_dir', tokens: 550 },
                      { label: 'web_search', tokens: 450 },
                    ],
                  },
                  {
                    id: 'mcp:github',
                    kind: 'mcp',
                    serverName: 'github',
                    count: 4,
                    tokens: 4_800,
                    tools: [
                      { label: 'mcp__github__create_pull_request', tokens: 1_600 },
                      { label: 'mcp__github__list_issues', tokens: 1_300 },
                      { label: 'mcp__github__get_file_contents', tokens: 1_100 },
                      { label: 'mcp__github__search_code', tokens: 800 },
                    ],
                  },
                  {
                    id: 'plugin',
                    kind: 'plugin',
                    count: 2,
                    tokens: 2_400,
                    tools: [
                      { label: 'token_usage_stats', tokens: 1_500 },
                      { label: 'worktree_status', tokens: 900 },
                    ],
                  },
                ],
                topTools: [
                  { name: 'run_command', groupKind: 'builtin', tokens: 2_200 },
                  { name: 'read_file', groupKind: 'builtin', tokens: 1_600 },
                  { name: 'mcp__github__create_pull_request', groupKind: 'mcp', serverName: 'github', tokens: 1_600 },
                  { name: 'token_usage_stats', groupKind: 'plugin', tokens: 1_500 },
                  { name: 'replace_file_content', groupKind: 'builtin', tokens: 1_400 },
                ],
              },
            },
            dynamic: {
              conversationTokens: 13_600,
              injectedTokens: 6_800,
              injectedByCategory: [
                {
                  category: 'agent-instructions',
                  count: 2,
                  tokens: 3_400,
                  entries: [
                    { label: '~/workspace/dsh-token-usage/AGENTS.md', tokens: 2_100 },
                    { label: '~/.agents/AGENTS.md', tokens: 1_300 },
                  ],
                },
                {
                  category: 'runtime-snapshot',
                  count: 2,
                  tokens: 1_900,
                  entries: [
                    { label: 'git-status', tokens: 1_100 },
                    { label: 'workspace-files', tokens: 800 },
                  ],
                },
                {
                  category: 'skill-invocation',
                  count: 1,
                  tokens: 1_500,
                  entries: [
                    { label: 'readme-screenshot-refresh', tokens: 1_500 },
                  ],
                },
              ],
              summaryTokens: 3_600,
              summaryCount: 1,
            },
            lastStaticShift: {
              reason: 'compaction',
              seq: 64,
              deltaTokens: -1_264_000,
            },
          },
        },
        avoidableWaste: {
          total: 0.14,
          shareOfSessionCost: 0.14 / totalCost,
          cacheWasteCost: 0.03,
          staleDragCost: 0.11,
          failedRetryCost: 0,
        },
        economics: {
          turnFloorCost: 0.064,
          tokensToTrigger: 626_000,
          estimatedTurnsToTrigger: 22,
          breakEvenTurns: null,
          breakEvenBreakdown: {
            estimatedPostTokens: 68_000,
            estimatedCapex: 0.12,
            estimatedSavingPerTurn: 0.004,
            retainRatioSource: 'session-history',
          },
        },
        axes: {
          locality: {
            level: 'ok',
            steadyTurnCount: 50,
            recentAvgPrefixRetention: 0.986,
            cacheWasteCost: 0.03,
          },
          rot: {
            level: 'ok',
            graceTurnsTau: 3,
            staleCount: 1,
            staleTokens: 28_400,
            rotRatio: 0.163,
            staleTaxRatio: 0.032,
            staleDragCost: 0.11,
            topStaleItems: [{
              toolName: 'read_file',
              targetSummary: '~/workspace/dsh-token-usage/src/stats.ts',
              estimatedTokens: 28_400,
              stayedTurns: 7,
              overAgeTurns: 4,
              dragCost: 0.11,
            }],
          },
          pressure: {
            level: 'ok',
            effectivePressure: 0.218,
            latestCompactionPageFaults: 0,
          },
        },
        compactionRois: [{
          attemptId: 'compaction:' + SESSION_ID + ':28',
          beforePromptTokens: 1_512_000,
          afterPromptTokens: 248_000,
          droppedTokens,
          subsequentTurns,
          compactionCallCost: compactionCost,
          netSavings,
          workingSetPageFaultFiles: [],
          cacheReadUnitPricePerM: cacheReadUnitPerM,
        }],
      };

      return {
        ...basePayload,
        requestSeries,
        mainRequestSeries,
        requestSequence,
        mainRequestSequence,
        auxSummary: { count: auxCount, tokens: auxTokens, cost: auxCost },
        timing: {
          ttftMs: ttftMsSum,
          ttftSteps,
          decodeMs: decodeMsSum,
          decodeTokens: decodeTokensSum,
        },
        requestDetails: {
          items: recentDesc,
          limit: 20,
          asOf: calls[calls.length - 1].epochMs + 2_000,
          activeCount: 0,
          liveCapability: 'lifecycle',
          conversation: { state: 'turn-complete' },
        },
        subagents: { teamMode: false, children: [] },
        contextHealth,
      };
    }

    // -----------------------------------------------------------------------
    // 2. Golden 30-day whole-workspace ledger (2026-11-05 .. 2026-12-04)
    //    Realistic weekday peak + weekend all-day off-peak profile across public
    //    projects, four model families, auxiliary overhead, and context health.
    // -----------------------------------------------------------------------
    const dayLedger = [];
    const PROJECTS = [
      { name: 'dsh-token-usage', cwd: '~/workspace/dsh-token-usage', sessions: 26, weight: 0.34 },
      { name: 'deepseek-harness', cwd: '~/workspace/deepseek-harness', sessions: 19, weight: 0.24 },
      { name: 'dsh-worktree', cwd: '~/workspace/dsh-worktree', sessions: 12, weight: 0.15 },
      { name: 'model-price-table', cwd: '~/workspace/model-price-table', sessions: 9, weight: 0.11 },
      { name: 'dsh-session-tools', cwd: '~/workspace/dsh-session-tools', sessions: 8, weight: 0.08 },
      { name: 'magpie', cwd: '~/workspace/magpie', sessions: 6, weight: 0.05 },
      { name: 'dsh-claude-style', cwd: '~/workspace/dsh-claude-style', sessions: 4, weight: 0.03 },
    ];

    for (let offset = -29; offset <= 0; offset++) {
      const day = bjDayShift(ANCHOR_DAY, offset);
      const wd = bjWeekdayOf(day);
      const isWeekend = wd === 6 || wd === 7;
      // Rich activity wave across 30 days, with zero weekends peak cost
      const wave = [
        0.55, 0.72, 0.35, 0.25, 0.88, 1.05, 0.94, 1.18, 0.82, 0.42,
        0.30, 0.96, 1.24, 1.38, 1.12, 0.92, 0.38, 0.32, 1.08, 1.29,
        1.16, 0.95, 1.22, 0.44, 0.34, 1.14, 1.36, 1.09, 1.18, 1.32,
      ][offset + 29] || 0.8;

      const entries = [];
      // 1) deepseek-v4.1-flash (flagship model: weekday split between peak & off-peak; weekend 100% off-peak)
      const dsReqs = Math.round(138 * wave);
      const peakRatio = isWeekend ? 0 : (0.48 + ((offset + 30) % 3) * 0.05);
      const peakReqs = Math.round(dsReqs * peakRatio);
      const offReqs = Math.max(1, dsReqs - peakReqs);
      if (peakReqs > 0) {
        entries.push({
          model: 'deepseek-v4.1-flash',
          provider: 'deepseek',
          isPeak: true,
          totals: {
            requests: peakReqs,
            inputTokens: peakReqs * 14_800,
            outputTokens: peakReqs * 2_420,
            cacheReadTokens: peakReqs * 425_000,
            cacheWriteTokens: 0,
            failures: offset % 5 === 0 ? 1 : 0,
            compactions: offset === -16 || offset === -4 ? 1 : 0,
          },
        });
      }
      entries.push({
        model: 'deepseek-v4.1-flash',
        provider: 'deepseek',
        isPeak: false,
        totals: {
          requests: offReqs,
          inputTokens: offReqs * 12_800,
          outputTokens: offReqs * 1_960,
          cacheReadTokens: offReqs * 380_000,
          cacheWriteTokens: 0,
          failures: offset % 7 === 0 ? 1 : 0,
          compactions: offset === -8 || offset === 0 ? 1 : 0,
        },
      });

      // 2) deepseek-v4-pro (complex reasoning turns)
      const proReqs = Math.max(3, Math.round(24 * wave));
      const proPeakReqs = isWeekend ? 0 : Math.max(1, Math.round(proReqs * 0.50));
      const proOffReqs = proReqs - proPeakReqs;
      if (proPeakReqs > 0) {
        entries.push({
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
          isPeak: true,
          totals: {
            requests: proPeakReqs,
            inputTokens: proPeakReqs * 17_200,
            outputTokens: proPeakReqs * 3_420,
            cacheReadTokens: proPeakReqs * 442_000,
            cacheWriteTokens: 0,
            failures: 0,
            compactions: 0,
          },
        });
      }
      if (proOffReqs > 0) {
        entries.push({
          model: 'deepseek-v4-pro',
          provider: 'deepseek',
          isPeak: false,
          totals: {
            requests: proOffReqs,
            inputTokens: proOffReqs * 15_800,
            outputTokens: proOffReqs * 3_040,
            cacheReadTokens: proOffReqs * 412_000,
            cacheWriteTokens: 0,
            failures: 0,
            compactions: 0,
          },
        });
      }

      // 3) glm-5.4 & MiniMax-M4 (flat-rate peer models)
      const glmReqs = Math.round(14 * wave);
      entries.push({
        model: 'glm-5.4',
        provider: 'zhipu',
        isPeak: false,
        totals: {
          requests: glmReqs,
          inputTokens: glmReqs * 10_600,
          outputTokens: glmReqs * 1_640,
          cacheReadTokens: glmReqs * 290_000,
          cacheWriteTokens: 0,
          failures: offset % 9 === 0 ? 1 : 0,
          compactions: 0,
        },
      });
      const mmReqs = Math.round(12 * wave);
      entries.push({
        model: 'MiniMax-M4',
        provider: 'magpie',
        isPeak: false,
        totals: {
          requests: mmReqs,
          inputTokens: mmReqs * 8_800,
          outputTokens: mmReqs * 1_520,
          cacheReadTokens: mmReqs * 240_000,
          cacheWriteTokens: 0,
          failures: 0,
          compactions: 0,
        },
      });

      // Precompute costs per entry (applying custom provider multipliers when set)
      for (const e of entries) {
        const { cost, offPeakCost } = calcCost(e.totals, e.model, e.isPeak);
        const mult = PROVIDER_COST_MULTIPLIERS[e.provider] ?? 1;
        e.cost = cost * mult;
        e.offPeakCost = offPeakCost * mult;
        e.saving = Math.max(0, e.cost - e.offPeakCost);
      }

      dayLedger.push({ day, offset, isWeekend, entries });
    }

    const DAILY_BUDGET_LIMIT = 30;
    const MONTHLY_BUDGET_LIMIT = 180;
    const BUDGET_WARN_RATIO = 0.8;
    const todayCostRmb = dayLedger
      .filter(d => d.day === ANCHOR_DAY)
      .reduce((sum, d) => sum + d.entries.reduce((s, e) => s + e.cost, 0), 0);
    const monthKey = ANCHOR_DAY.slice(0, 7);
    const monthPrefix = monthKey + '-';
    const monthCostRmb = dayLedger
      .filter(d => d.day.startsWith(monthPrefix))
      .reduce((sum, d) => sum + d.entries.reduce((s, e) => s + e.cost, 0), 0);
    const dailyRatio = todayCostRmb / DAILY_BUDGET_LIMIT;
    const monthlyRatio = monthCostRmb / MONTHLY_BUDGET_LIMIT;
    const dailyLevel = dailyRatio >= 1 ? 'exceeded' : dailyRatio >= BUDGET_WARN_RATIO ? 'warn' : 'ok';
    const monthlyLevel = monthlyRatio >= 1 ? 'exceeded' : monthlyRatio >= BUDGET_WARN_RATIO ? 'warn' : 'ok';
    const budgetRank = l => (l === 'exceeded' ? 2 : l === 'warn' ? 1 : 0);
    const overallBudgetLevel = budgetRank(dailyLevel) >= budgetRank(monthlyLevel) ? dailyLevel : monthlyLevel;
    const DEMO_BUDGET = {
      currency: 'CNY',
      warnRatio: BUDGET_WARN_RATIO,
      hardBlock: false,
      costReady: true,
      periods: [
        {
          period: 'daily',
          key: ANCHOR_DAY,
          limit: DAILY_BUDGET_LIMIT,
          spent: todayCostRmb,
          ratio: dailyRatio,
          level: dailyLevel,
        },
        {
          period: 'monthly',
          key: monthKey,
          limit: MONTHLY_BUDGET_LIMIT,
          spent: monthCostRmb,
          ratio: monthlyRatio,
          level: monthlyLevel,
        },
      ],
      overall: overallBudgetLevel,
      blocked: false,
    };

    const DEMO_SESSION_ROWS = [
      {
        sessionId: SESSION_ID,
        title: 'DeepSeek V4 峰谷计费全链路改造 · Peak/off-peak billing & context checkup',
        cwd: '~/workspace/dsh-token-usage',
        childCount: 2,
        share: 0.145,
        lastDayOffset: 0,
        modelSummary: 'deepseek-v4.1-flash',
        health: { level: 'ok', waste: 0.14, pressure: 0.218, retention: 0.986, reason: 'healthy' },
      },
      {
        sessionId: 'demo-session-2',
        title: 'UsageView 顶部超薄单行总览带 · Compact KPI overview band',
        cwd: '~/workspace/dsh-token-usage',
        childCount: 1,
        share: 0.125,
        lastDayOffset: -1,
        modelSummary: 'deepseek-v4-pro',
        health: { level: 'warn', waste: 4.86, pressure: 0.64, retention: 0.892, reason: 'axis-rot' },
      },
      {
        sessionId: 'demo-session-3',
        title: 'Pricing calendar holiday rules · 法定节假日全天闲时日历联动',
        cwd: '~/workspace/model-price-table',
        share: 0.105,
        lastDayOffset: -2,
        modelSummary: 'deepseek-v4.1-flash',
        health: { level: 'ok', waste: 0.04, pressure: 0.19, retention: 0.991, reason: 'healthy' },
      },
      {
        sessionId: 'demo-session-4',
        title: 'Cordis plugin lifecycle audit · Session projection cache key',
        cwd: '~/workspace/deepseek-harness',
        childCount: 3,
        share: 0.095,
        lastDayOffset: -3,
        modelSummary: 'glm-5.4',
        health: { level: 'warn', waste: 6.42, pressure: 0.71, retention: 0.845, reason: 'axis-locality' },
      },
      {
        sessionId: 'demo-session-5',
        title: 'Worktree parallel merge gate · 并行分支工作区验证',
        cwd: '~/workspace/dsh-worktree',
        share: 0.082,
        lastDayOffset: -4,
        modelSummary: 'deepseek-v4.1-flash',
        health: { level: 'ok', waste: 0.08, pressure: 0.31, retention: 0.974, reason: 'healthy' },
      },
      {
        sessionId: 'demo-session-6',
        title: 'Request pool streaming EMA calibration · 流式吐字实时校准',
        cwd: '~/workspace/dsh-token-usage',
        share: 0.074,
        lastDayOffset: -5,
        modelSummary: 'deepseek-v4.1-flash',
        health: { level: 'ok', waste: 0.02, pressure: 0.25, retention: 0.988, reason: 'healthy' },
      },
      {
        sessionId: 'demo-session-7',
        title: 'Trajectory jump & compaction ROI audit · 压缩回本审计',
        cwd: '~/workspace/dsh-session-tools',
        share: 0.068,
        lastDayOffset: -6,
        modelSummary: 'MiniMax-M4',
        health: { level: 'warn', waste: 3.18, pressure: 0.58, retention: 0.905, reason: 'compaction-page-fault' },
      },
      {
        sessionId: 'demo-session-8',
        title: 'Magpie gateway multi-pool quota sync · 网关余量聚合',
        cwd: '~/workspace/magpie',
        share: 0.061,
        lastDayOffset: -7,
        modelSummary: 'glm-5.4',
        health: { level: 'ok', waste: 0.05, pressure: 0.22, retention: 0.982, reason: 'healthy' },
      },
    ];

    function buildWholePayload(params) {
      const from = params.get('from') || '';
      const to = params.get('to') || '';
      const filteredDays = dayLedger.filter(d => (from === '' || d.day >= from) && (to === '' || d.day <= to));
      const activeDays = filteredDays.length > 0 ? filteredDays : dayLedger;

      const total = emptyTotals();
      const byDay = [];
      const byModelMap = new Map();
      const byProviderMap = new Map();
      let totalCost = 0;
      let peakCost = 0;
      let offPeakCost = 0;
      let peakRequests = 0;
      let peakTokens = 0;
      let offPeakSaving = 0;

      for (const d of activeDays) {
        const dayTotals = emptyTotals();
        let dayCost = 0;
        let dayPeakCost = 0;
        for (const e of d.entries) {
          addTotals(total, e.totals);
          addTotals(dayTotals, e.totals);
          totalCost += e.cost;
          dayCost += e.cost;
          if (e.isPeak) {
            peakCost += e.cost;
            dayPeakCost += e.cost;
            peakRequests += e.totals.requests;
            peakTokens += e.totals.inputTokens + e.totals.outputTokens + e.totals.cacheReadTokens + e.totals.cacheWriteTokens;
            offPeakSaving += e.saving;
          } else {
            offPeakCost += e.cost;
          }

          if (!byModelMap.has(e.model)) {
            byModelMap.set(e.model, { model: e.model, totals: emptyTotals(), cost: 0 });
          }
          const m = byModelMap.get(e.model);
          addTotals(m.totals, e.totals);
          m.cost += e.cost;

          if (!byProviderMap.has(e.provider)) {
            byProviderMap.set(e.provider, { provider: e.provider, totals: emptyTotals(), cost: 0 });
          }
          const p = byProviderMap.get(e.provider);
          addTotals(p.totals, e.totals);
          p.cost += e.cost;
        }
        byDay.push({
          day: d.day,
          totals: dayTotals,
          cost: dayCost,
          ...(dayPeakCost > 0 ? { peakCost: dayPeakCost } : {}),
        });
      }

      if (total.failures > 0) {
        total.failuresByCode = { RATE_LIMIT: Math.max(1, total.failures - 2), TRANSPORT: 2 };
      }

      const daysRatio = activeDays.length / dayLedger.length;
      const byModel = [...byModelMap.values()].sort((a, b) => b.cost - a.cost).map((m, idx) => {
        const tps = m.model === 'deepseek-v4.1-flash' ? 156 : m.model === 'deepseek-v4-pro' ? 98 : m.model === 'glm-5.4' ? 84 : 112;
        const ttft = m.model === 'deepseek-v4.1-flash' ? 1380 : m.model === 'deepseek-v4-pro' ? 2450 : 1920;
        return {
          ...m,
          perf: {
            tokensPerSec: tps - idx * 2,
            firstTokenMs: ttft,
            latencyMs: ttft + 9600,
            timedRequests: m.totals.requests,
            samples: Math.max(10, m.totals.requests - 2),
          },
        };
      });
      const byProvider = [...byProviderMap.values()].sort((a, b) => b.cost - a.cost);

      // Reconcile projectRows & sessionRows strictly with total/totalCost
      const scaleRowTotals = (ratio) => ({
        requests: Math.max(1, Math.round(total.requests * ratio)),
        inputTokens: Math.round(total.inputTokens * ratio),
        outputTokens: Math.round(total.outputTokens * ratio),
        cacheReadTokens: Math.round(total.cacheReadTokens * ratio),
        cacheWriteTokens: Math.round(total.cacheWriteTokens * ratio),
        failures: 0,
      });

      const projectRows = PROJECTS.map(proj => ({
        name: proj.name,
        cwd: proj.cwd,
        sessionCount: Math.max(1, Math.round(proj.sessions * daysRatio)),
        totals: scaleRowTotals(proj.weight),
        cost: totalCost * proj.weight,
      }));

      const sessionRows = DEMO_SESSION_ROWS.map(row => {
        const lastMs = Date.parse(bjDayShift(ANCHOR_DAY, Math.max(-(activeDays.length - 1), row.lastDayOffset)) + 'T15:18:00+08:00');
        return {
          sessionId: row.sessionId,
          title: row.title,
          cwd: row.cwd,
          ...(row.childCount ? { childCount: row.childCount } : {}),
          totals: scaleRowTotals(row.share),
          cost: totalCost * row.share,
          firstTime: lastMs - 4 * 3600000,
          lastTime: lastMs,
          modelSummary: row.modelSummary,
          contextHealth: {
            version: 1,
            scannedAt: FROZEN_NOW_MS,
            peakContextTokens: 820_000,
            avoidableWaste: row.health.waste * daysRatio,
            prefixRetention: row.health.retention,
            staleDragCost: row.health.waste * 0.65 * daysRatio,
            effectivePressure: row.health.pressure,
            healthLevel: row.health.level,
            triggerReason: row.health.reason,
            currency: 'CNY',
            pricingReliable: true,
          },
        };
      });

      const auxReviewReqs = Math.max(4, Math.round(148 * daysRatio));
      const auxTitleReqs = Math.max(3, Math.round(112 * daysRatio));
      const auxReviewCost = 1.94 * daysRatio;
      const auxTitleCost = 0.24 * daysRatio;
      const aux = {
        total: {
          requests: auxReviewReqs + auxTitleReqs,
          inputTokens: (auxReviewReqs + auxTitleReqs) * 1800,
          outputTokens: auxReviewReqs * 210 + auxTitleReqs * 36,
          cacheReadTokens: auxReviewReqs * 14000,
          cacheWriteTokens: 0,
        },
        cost: auxReviewCost + auxTitleCost,
        byKind: [
          {
            auxKind: 'auto-review',
            totals: { requests: auxReviewReqs, inputTokens: auxReviewReqs * 1800, outputTokens: auxReviewReqs * 210, cacheReadTokens: auxReviewReqs * 14000, cacheWriteTokens: 0 },
            cost: auxReviewCost,
            byModel: [{ model: 'deepseek-v4.1-flash', totals: { requests: auxReviewReqs, inputTokens: auxReviewReqs * 1800, outputTokens: auxReviewReqs * 210, cacheReadTokens: auxReviewReqs * 14000, cacheWriteTokens: 0 }, cost: auxReviewCost }],
          },
          {
            auxKind: 'session-title',
            totals: { requests: auxTitleReqs, inputTokens: auxTitleReqs * 1800, outputTokens: auxTitleReqs * 36, cacheReadTokens: 0, cacheWriteTokens: 0 },
            cost: auxTitleCost,
            byModel: [{ model: 'deepseek-v4.1-flash', totals: { requests: auxTitleReqs, inputTokens: auxTitleReqs * 1800, outputTokens: auxTitleReqs * 36, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: auxTitleCost }],
          },
        ],
      };

      const webCalls = Math.max(2, Math.round(64 * daysRatio));
      const web = {
        calls: webCalls,
        failures: 0,
        byTool: [
          { tool: 'web_search', calls: Math.round(webCalls * 0.35), failures: 0 },
          { tool: 'web_fetch', calls: webCalls - Math.round(webCalls * 0.35), failures: 0 },
        ],
      };

      // Build 24h rows when single day requested
      const singleDay = from !== '' && from === to;
      const byHour = [];
      if (singleDay) {
        const dRow = activeDays[0];
        const hourWeights = [
          [9, 0.14, true], [10, 0.18, true], [11, 0.16, true],
          [12, 0.11, false], [13, 0.09, false],
          [14, 0.15, true], [15, 0.10, true], [20, 0.07, false],
        ];
        for (const [hr, w, isPeakHr] of hourWeights) {
          const isPeak = !dRow.isWeekend && isPeakHr;
          const hTotals = scaleRowTotals(w);
          const hCost = dRow.entries.reduce((s, e) => s + e.cost, 0) * w;
          byHour.push({
            hour: from + 'T' + String(hr).padStart(2, '0'),
            model: 'deepseek-v4.1-flash',
            totals: hTotals,
            cost: hCost,
            ...(isPeak ? { peakCost: hCost * 0.85 } : {}),
          });
        }
      }

      const abnormal = sessionRows.filter(s => s.contextHealth.healthLevel !== 'ok');

      // Build strictly-conserved R5-a ActivityInsights aligned with activeDays & DS peak slots
      function allocInt(sumTarget, weights) {
        const out = new Array(weights.length).fill(0);
        const wSum = weights.reduce((s, w) => s + (w > 0 ? w : 0), 0);
        if (sumTarget <= 0 || wSum <= 0) return out;
        let flooredSum = 0;
        const fracs = weights.map((w, idx) => {
          if (w <= 0) return { idx, f: -1 };
          const exact = (sumTarget * w) / wSum;
          const fl = Math.floor(exact);
          out[idx] = fl;
          flooredSum += fl;
          return { idx, f: exact - fl };
        }).filter(x => x.f >= 0).sort((a, b) => (b.f - a.f) || (a.idx - b.idx));
        let rem = sumTarget - flooredSum;
        for (let i = 0; i < fracs.length && rem > 0; i++) {
          out[fracs[i].idx] += 1;
          rem -= 1;
        }
        return out;
      }

      const HOUR_WEIGHTS = [
        0.008, 0.004, 0.002, 0.001, 0.001, 0.002, 0.005, 0.012,
        0.025, 0.055, 0.088, 0.092, 0.042, 0.036, 0.085, 0.096,
        0.090, 0.074, 0.040, 0.048, 0.084, 0.094, 0.078, 0.048,
      ];
      const PEAK_SCHEDULE_HOURS = [9, 10, 11, 14, 15, 16, 17];
      const totalReqs = total.requests;
      const totalToks = total.inputTokens + total.outputTokens + total.cacheReadTokens + total.cacheWriteTokens;
      const hourReqs = allocInt(totalReqs, HOUR_WEIGHTS);
      const hourToks = allocInt(totalToks, hourReqs);

      let weekdayRequests = 0;
      let weekendRequests = 0;
      let peakEligibleReqs = 0;
      let activeDaysCount = 0;
      for (const d of activeDays) {
        const dayReqs = d.entries.reduce((s, e) => s + e.totals.requests, 0);
        if (dayReqs > 0) activeDaysCount += 1;
        if (d.isWeekend) weekendRequests += dayReqs;
        else weekdayRequests += dayReqs;
        for (const e of d.entries) {
          if (MODEL_RATES[e.model]?.dailySlots?.length) {
            peakEligibleReqs += e.totals.requests;
          }
        }
      }

      const peakWeights = HOUR_WEIGHTS.map((w, h) => (PEAK_SCHEDULE_HOURS.includes(h) ? Math.min(w, hourReqs[h]) : 0));
      const hourPeakReqs = allocInt(Math.min(peakRequests, peakEligibleReqs), peakWeights);
      // Cap each hour's peakRequests by its total requests and rebalance any overflow within peak hours
      let peakOverflow = 0;
      for (const h of PEAK_SCHEDULE_HOURS) {
        if (hourPeakReqs[h] > hourReqs[h]) {
          peakOverflow += hourPeakReqs[h] - hourReqs[h];
          hourPeakReqs[h] = hourReqs[h];
        }
      }
      while (peakOverflow > 0) {
        let moved = false;
        for (const h of PEAK_SCHEDULE_HOURS) {
          if (peakOverflow === 0) break;
          if (hourPeakReqs[h] < hourReqs[h]) {
            hourPeakReqs[h] += 1;
            peakOverflow -= 1;
            moved = true;
          }
        }
        if (!moved) break;
      }

      const activityHours = Array.from({ length: 24 }, (_, hour) => ({
        hour,
        requests: hourReqs[hour],
        tokens: hourToks[hour],
        peakRequests: hourPeakReqs[hour],
      }));

      let bestWinStart = 0;
      let bestWinReqs = -1;
      let bestWinToks = -1;
      for (let h = 0; h <= 21; h++) {
        const rSum = activityHours[h].requests + activityHours[h + 1].requests + activityHours[h + 2].requests;
        const tSum = activityHours[h].tokens + activityHours[h + 1].tokens + activityHours[h + 2].tokens;
        if (rSum > bestWinReqs || (rSum === bestWinReqs && tSum > bestWinToks)) {
          bestWinStart = h;
          bestWinReqs = rSum;
          bestWinToks = tSum;
        }
      }
      let peakWinStart = bestWinStart;
      let peakWinEnd = bestWinStart + 3;
      while (peakWinStart < peakWinEnd && activityHours[peakWinStart].requests === 0) peakWinStart += 1;
      while (peakWinEnd > peakWinStart && activityHours[peakWinEnd - 1].requests === 0) peakWinEnd -= 1;

      const topModelRow = [...byModelMap.values()].sort((a, b) => (b.totals.requests - a.totals.requests) || a.model.localeCompare(b.model))[0];
      const mainRequests = Math.round(totalReqs * 0.82);
      const subagentRequests = Math.max(0, totalReqs - mainRequests);
      const actualPeakSplitPeak = activityHours.reduce((s, b) => s + b.peakRequests, 0);
      const actualPeakSplitOffPeak = Math.max(0, peakEligibleReqs - actualPeakSplitPeak);

      const activity = {
        totalRequests: totalReqs,
        activeDays: activeDaysCount,
        streak: { current: 14, longest: 26, totalActiveDays: 42 },
        hours: activityHours,
        ...(bestWinReqs > 0 ? { peakWindow: { startHour: peakWinStart, endHour: peakWinEnd, requests: bestWinReqs } } : {}),
        peakScheduleHours: PEAK_SCHEDULE_HOURS,
        ...(peakEligibleReqs > 0 ? { peakSplit: { peakRequests: actualPeakSplitPeak, offPeakRequests: actualPeakSplitOffPeak } } : {}),
        dayKind: { weekdayRequests, weekendRequests },
        delegation: { mainRequests, subagentRequests },
        ...(topModelRow && totalReqs > 0 ? { topModel: { model: topModelRow.model, requests: topModelRow.totals.requests, share: topModelRow.totals.requests / totalReqs } } : {}),
      };

      return {
        scope: 'whole',
        feedVersion: 153,
        costState: 'ready',
        modelResolutions: [],
        dataDir: '~/.dsh/token-usage',
        currency: 'CNY',
        usdExchangeRate: 7.2,
        providerNames: PROVIDER_NAMES,
        availableProviders: AVAILABLE_PROVIDERS,
        providerCostMultipliers: PROVIDER_COST_MULTIPLIERS,
        total,
        totalCost,
        ...(peakRequests > 0 ? { peakBreakdown: { peakCost, offPeakCost, peakRequests, peakTokens, offPeakSaving } } : {}),
        unpricedModels: [],
        pricing: MODEL_RATES,
        byDay,
        byHour,
        byModel,
        byProvider,
        sessionRows,
        projectRows,
        aux,
        web,
        recent: [],
        contextHealthOverview: {
          totalSessions: 84,
          scannedSessions: 84,
          unscannedSessions: 0,
          distribution: { ok: 72, warn: 11, critical: 1 },
          extraLossByCurrency: [{
            currency: 'CNY',
            total: 18.42 * daysRatio,
            oldToolReread: 11.24 * daysRatio,
            cacheMissDiff: 5.86 * daysRatio,
            retry: 1.32 * daysRatio,
            pricedSessionCount: 84,
            scannedSessionCost: totalCost,
          }],
          unpricedAbnormalCount: 0,
          aggregates: { avgOldToolRatio: 0.142, avgCacheReuseRate: 0.964, highPressureSessionCount: 4, modelSwitchSessionCount: 6 },
          abnormalSessions: abnormal.map(s => ({
            sessionId: s.sessionId,
            title: s.title,
            cwd: s.cwd,
            modelSummary: s.modelSummary,
            healthLevel: s.contextHealth.healthLevel,
            triggerReason: s.contextHealth.triggerReason,
            currency: 'CNY',
            pricingReliable: true,
            extraLossTotal: s.contextHealth.avoidableWaste,
            oldToolReread: s.contextHealth.staleDragCost,
            cacheMissDiff: (s.contextHealth.avoidableWaste || 0) * 0.35,
            retryCost: 0,
            activeContextTokens: 320_000,
            contextWindow: 1_000_000,
            effectivePressure: s.contextHealth.effectivePressure,
            oldToolRatio: 0.24,
            prefixRetention: s.contextHealth.prefixRetention,
            latestCompactionPageFaults: 0,
            modelSwitchCount: 1,
            lastTime: s.lastTime,
          })),
          abnormalTotalCount: 12,
          advisories: {
            total: 9,
            warnCount: 7,
            criticalCount: 2,
            accepted: 5,
            declined: 2,
            ignored: 1,
            turnEnded: 1,
            advisoryOnly: 0,
            pending: 0,
            acceptanceRate: 5 / 8,
            totalSavedTokens: 1_940_000,
            rows: [
              {
                id: 'adv-1',
                ts: FROZEN_NOW_MS - 42 * 60_000,
                sessionId: 'demo-session-2',
                sessionTitle: 'UsageView 顶部超薄单行总览带 · Compact KPI overview band',
                cwd: '~/workspace/dsh-token-usage',
                model: 'deepseek-v4-pro',
                level: 'warn',
                triggerReason: 'axis-rot',
                occupancyPct: 68,
                activeTokens: 680_000,
                outcome: 'accepted',
                reason: 'Older read_file outputs dominate active context; compacting before test run.',
                retainMode: 'normal',
                compactionStatus: 'succeeded',
                savedTokens: 540_000,
              },
              {
                id: 'adv-2',
                ts: FROZEN_NOW_MS - 115 * 60_000,
                sessionId: 'demo-session-2',
                sessionTitle: 'UsageView 顶部超薄单行总览带 · Compact KPI overview band',
                cwd: '~/workspace/dsh-token-usage',
                model: 'deepseek-v4-pro',
                level: 'warn',
                triggerReason: 'axis-rot',
                occupancyPct: 54,
                activeTokens: 540_000,
                outcome: 'declined',
                reason: 'Still cross-referencing CSS tokens across two open edits.',
                cooldownSteps: 4,
              },
              {
                id: 'adv-3',
                ts: FROZEN_NOW_MS - 3 * 3600_000,
                sessionId: 'demo-session-4',
                sessionTitle: 'Cordis plugin lifecycle audit · Session projection cache key',
                cwd: '~/workspace/deepseek-harness',
                model: 'glm-5.4',
                level: 'critical',
                triggerReason: 'axis-pressure',
                occupancyPct: 84,
                activeTokens: 840_000,
                outcome: 'accepted',
                reason: 'Approaching auto-compact threshold during multi-file audit.',
                retainMode: 'aggressive',
                compactionStatus: 'succeeded',
                savedTokens: 690_000,
              },
              {
                id: 'adv-4',
                ts: FROZEN_NOW_MS - 5 * 3600_000,
                sessionId: 'demo-session-4',
                sessionTitle: 'Cordis plugin lifecycle audit · Session projection cache key',
                cwd: '~/workspace/deepseek-harness',
                model: 'glm-5.4',
                level: 'warn',
                triggerReason: 'axis-locality',
                occupancyPct: 62,
                activeTokens: 620_000,
                outcome: 'ignored',
              },
              {
                id: 'adv-5',
                ts: FROZEN_NOW_MS - 26 * 3600_000,
                sessionId: 'demo-session-7',
                sessionTitle: 'Trajectory jump & compaction ROI audit · 压缩回本审计',
                cwd: '~/workspace/dsh-session-tools',
                model: 'MiniMax-M4',
                level: 'critical',
                triggerReason: 'axis-rot',
                occupancyPct: 79,
                activeTokens: 790_000,
                outcome: 'accepted',
                reason: 'Completed log parser verification; safe to summarize earlier trace.',
                retainMode: 'normal',
                compactionStatus: 'succeeded',
                savedTokens: 710_000,
              },
              {
                id: 'adv-6',
                ts: FROZEN_NOW_MS - 29 * 3600_000,
                sessionId: SESSION_ID,
                sessionTitle: DEMO_SESSION_ROWS[0].title,
                cwd: '~/workspace/dsh-token-usage',
                model: 'deepseek-v4.1-flash',
                level: 'warn',
                triggerReason: 'axis-pressure',
                occupancyPct: 61,
                activeTokens: 610_000,
                outcome: 'turn-ended',
              },
            ],
          },
        },
        activity,
        budget: DEMO_BUDGET,
      };
    }

    function buildBillSharePayload(params) {
      const from = params.get('from') || ANCHOR_DAY;
      const to = params.get('to') || ANCHOR_DAY;
      const dayKeys = [];
      let cursor = from;
      while (cursor <= to && dayKeys.length < 400) {
        dayKeys.push(cursor);
        cursor = bjDayShift(cursor, 1);
      }
      const filteredDays = dayLedger.filter(d => d.day >= from && d.day <= to);
      if (filteredDays.length === 0) {
        return {
          from: from, to: to, days: dayKeys.length, generatedAt: FROZEN_NOW_MS, hasData: false,
          privacy: { anonProject: false, hideCost: false },
          totalCost: 0, totalTokens: 0, requests: 0, inputTokens: 0, outputTokens: 0,
          cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, cacheSavedCost: 0,
          offPeakSavedCost: 0, offPeakShare: 0, previousCost: null, previousCostDelta: null,
          models: [], topModels: [], otherModels: { count: 0, tokens: 0, cost: 0, tokenShare: 0, costShare: 0 },
          topProject: null,
          daily: dayKeys.map(day => ({ day: day, requests: 0, tokens: 0, cost: 0, costShare: 0 })),
          peakDay: null, activeDays: 0,
        };
      }
      const base = buildWholePayload(new URLSearchParams({ from: from, to: to }));
      const total = base.total;
      const totalTokens = total.inputTokens + total.outputTokens + total.cacheReadTokens + total.cacheWriteTokens;
      const byDayMap = new Map(base.byDay.map(d => [d.day, d]));
      const daily = dayKeys.map(day => {
        const d = byDayMap.get(day);
        const tokens = d ? d.totals.inputTokens + d.totals.outputTokens + d.totals.cacheReadTokens + d.totals.cacheWriteTokens : 0;
        const cost = d ? d.cost : 0;
        return {
          day: day,
          requests: d ? d.totals.requests : 0,
          tokens: tokens,
          cost: cost,
          costShare: base.totalCost > 0 ? cost / base.totalCost : 0,
        };
      });
      const models = base.byModel.map(m => {
        const tokens = m.totals.inputTokens + m.totals.outputTokens + m.totals.cacheReadTokens + m.totals.cacheWriteTokens;
        return {
          model: m.model, requests: m.totals.requests, tokens: tokens, cost: m.cost,
          tokenShare: totalTokens > 0 ? tokens / totalTokens : 0,
          costShare: base.totalCost > 0 ? m.cost / base.totalCost : 0,
        };
      }).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens || a.model.localeCompare(b.model));
      const rest = models.slice(5);
      const otherModels = {
        count: rest.length,
        tokens: rest.reduce((sum, m) => sum + m.tokens, 0),
        cost: rest.reduce((sum, m) => sum + m.cost, 0),
        tokenShare: rest.reduce((sum, m) => sum + m.tokenShare, 0),
        costShare: rest.reduce((sum, m) => sum + m.costShare, 0),
      };
      let topProject = null;
      for (const p of base.projectRows) {
        const tokens = p.totals.inputTokens + p.totals.outputTokens + p.totals.cacheReadTokens + p.totals.cacheWriteTokens;
        if (!topProject || tokens > topProject.tokens) topProject = { name: p.name, tokens: tokens };
      }
      const peakDay = daily.reduce((best, d) => (d.cost > (best ? best.cost : 0) ? d : best), null);
      let cacheSavedCost = 0;
      let offPeakSavedCost = 0;
      let peakRuledRequests = 0;
      let offPeakRequests = 0;
      for (const d of filteredDays) {
        for (const e of d.entries) {
          const rule = MODEL_RATES[e.model];
          if (!rule) continue;
          const peakRates = e.isPeak && rule.dailySlots && rule.dailySlots[0] ? rule.dailySlots[0].rates : null;
          const rates = peakRates || rule.base;
          const cacheReadRate = rates.cacheReadPerMillion != null ? rates.cacheReadPerMillion : rates.inputPerMillion;
          const cacheReadTokens = e.totals.cacheReadTokens || 0;
          if (cacheReadRate < rates.inputPerMillion) {
            cacheSavedCost += cacheReadTokens * (rates.inputPerMillion - cacheReadRate) / 1e6;
          }
          if (rule.dailySlots && rule.dailySlots.length > 0) {
            peakRuledRequests += e.totals.requests;
            if (!e.isPeak) {
              offPeakRequests += e.totals.requests;
              const peakSlot = rule.dailySlots[0].rates;
              const peakCost = (
                (e.totals.inputTokens || 0) * peakSlot.inputPerMillion +
                (e.totals.outputTokens || 0) * peakSlot.outputPerMillion +
                (e.totals.cacheReadTokens || 0) * (peakSlot.cacheReadPerMillion != null ? peakSlot.cacheReadPerMillion : peakSlot.inputPerMillion) +
                (e.totals.cacheWriteTokens || 0) * (peakSlot.cacheWritePerMillion != null ? peakSlot.cacheWritePerMillion : peakSlot.inputPerMillion)
              ) / 1e6;
              offPeakSavedCost += Math.max(0, peakCost - e.cost);
            }
          }
        }
      }
      const prevTo = bjDayShift(from, -1);
      const prevFrom = bjDayShift(prevTo, -(dayKeys.length - 1));
      const prevDays = dayLedger.filter(d => d.day >= prevFrom && d.day <= prevTo);
      const previousCost = prevDays.length > 0
        ? prevDays.reduce((sum, d) => sum + d.entries.reduce((inner, e) => inner + e.cost, 0), 0)
        : null;
      const served = total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens;
      return {
        from: from,
        to: to,
        days: dayKeys.length,
        generatedAt: FROZEN_NOW_MS,
        hasData: total.requests > 0 || totalTokens > 0 || (total.failures || 0) > 0,
        privacy: { anonProject: false, hideCost: false },
        totalCost: base.totalCost,
        totalTokens: totalTokens,
        totalLatencyMs: total.requests * 7_800,
        requests: total.requests,
        inputTokens: total.inputTokens,
        outputTokens: total.outputTokens,
        cacheReadTokens: total.cacheReadTokens,
        cacheWriteTokens: total.cacheWriteTokens,
        cacheHitRate: served > 0 ? total.cacheReadTokens / served : 0,
        cacheSavedCost: cacheSavedCost,
        offPeakSavedCost: offPeakSavedCost,
        offPeakShare: peakRuledRequests > 0 ? offPeakRequests / peakRuledRequests : 0,
        previousCost: previousCost,
        previousCostDelta: previousCost !== null && previousCost > 0 ? (base.totalCost - previousCost) / previousCost : null,
        models: models,
        topModels: models.slice(0, 5),
        otherModels: otherModels,
        topProject: topProject ? { name: topProject.name, share: totalTokens > 0 ? topProject.tokens / totalTokens : 0 } : null,
        daily: daily,
        peakDay: peakDay,
        activeDays: daily.filter(d => d.requests > 0).length,
      };
    }

    return {
      anchorDay: ANCHOR_DAY,
      frozenNowMs: FROZEN_NOW_MS,
      sessionId: SESSION_ID,
      sessionTitle: DEMO_SESSION_ROWS[0].title,
      handleQuotas() {
        return {
          status: 'ok',
          intervalSec: 60,
          fetchedAt: FROZEN_NOW_MS,
          items: [
            {
              status: 'ok',
              intervalSec: 60,
              provider: 'zhipu',
              providerName: 'Zhipu GLM',
              adapterId: 'zhipu',
              fetchedAt: FROZEN_NOW_MS,
              planTier: 'Pro',
              windows: [
                { tier: 'five_hour', usedPercent: 34, resetAt: FROZEN_NOW_MS + (2 * 60 + 48) * 60_000 },
                { tier: 'weekly', usedPercent: 52, resetAt: FROZEN_NOW_MS + (3 * 24 + 5) * 3600_000 },
                { tier: 'monthly', usedPercent: 28, resetAt: FROZEN_NOW_MS + 18 * 24 * 3600_000 },
              ],
            },
            {
              status: 'ok',
              intervalSec: 60,
              provider: 'opencode-go',
              providerName: 'OpenCode Go',
              adapterId: 'opencode-go',
              fetchedAt: FROZEN_NOW_MS,
              windows: [
                { tier: 'five_hour', usedPercent: 18, resetAt: FROZEN_NOW_MS + (4 * 60 + 12) * 60_000 },
                { tier: 'weekly', usedPercent: 41, resetAt: FROZEN_NOW_MS + (2 * 24 + 14) * 3600_000 },
                { tier: 'monthly', usedPercent: 22, resetAt: FROZEN_NOW_MS + 21 * 24 * 3600_000 },
              ],
            },
            {
              status: 'ok',
              intervalSec: 60,
              provider: 'deepseek-account',
              providerName: 'DeepSeek',
              adapterId: 'deepseek-account',
              fetchedAt: FROZEN_NOW_MS,
              windows: [
                { tier: 'balance', balanceKind: 'recharge', remainingValue: 128.4, unit: 'cny' },
                { tier: 'balance', balanceKind: 'bonus', remainingValue: 12.0, unit: 'cny' },
              ],
            },
            {
              status: 'ok',
              intervalSec: 60,
              provider: 'minimax',
              providerName: 'MiniMax Coding Plan',
              adapterId: 'minimax',
              fetchedAt: FROZEN_NOW_MS,
              windows: [
                { tier: 'five_hour', usedPercent: 62, resetAt: FROZEN_NOW_MS + (1 * 60 + 25) * 60_000 },
                { tier: 'weekly', usedPercent: 39, resetAt: FROZEN_NOW_MS + (4 * 24 + 9) * 3600_000 },
              ],
            },
          ],
        };
      },
      handleStats(rawUrl) {
        const u = new URL(rawUrl, location.origin);
        const root = u.searchParams.get('root');
        if (root) {
          const scope = u.searchParams.get('scope') === 'subtree' ? 'tree' : 'session';
          const fields = u.searchParams.get('fields') === 'chip' ? 'chip' : 'session';
          return buildSessionPayload(scope, fields);
        }
        return buildWholePayload(u.searchParams);
      },
      handleBillShare(rawUrl) {
        const u = new URL(rawUrl, location.origin);
        return buildBillSharePayload(u.searchParams);
      },
      handleAnnualReport(rawUrl) {
        const u = new URL(rawUrl, location.origin);
        const year = Number(u.searchParams.get('year'));
        if (year !== DEMO_ANNUAL_REPORT.year) {
          return {
            ...DEMO_ANNUAL_REPORT,
            year,
            from: String(year) + '-01-01',
            to: String(year) + '-12-31',
            isYtd: false,
            hasData: false,
            privacy: { anonProject: false, hideCost: false },
            overview: {
              ...DEMO_ANNUAL_REPORT.overview,
              totalTokens: 0,
              requests: 0,
              billedCost: 0,
              referenceCost: 0,
              activeDays: 0,
              longestStreak: 0,
              firstRecord: null,
              busiestMonth: null,
              heatmap: DEMO_ANNUAL_REPORT.overview.heatmap.map(d => ({
                day: d.day.replace(/^\\d{4}/, String(year)),
                tokens: 0,
                requests: 0,
                cost: 0,
                level: 0,
              })),
            },
          };
        }
        return JSON.parse(JSON.stringify(DEMO_ANNUAL_REPORT));
      },
    };
  }`
}
