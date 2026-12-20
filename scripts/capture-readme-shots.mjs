#!/usr/bin/env node
/**
 * Deterministic bilingual README screenshot capturer for dsh-token-usage.
 *
 * Drives the user's running `dsh web` instance via Kimi WebBridge
 * (`http://127.0.0.1:10086/command`) in a single isolated working tab:
 *   1. Injects a `window.fetch` interceptor for `/token-usage/stats` so
 *      privacy sanitization runs at the data layer and never reverts on
 *      React re-renders, tab switches, or locale changes.
 *   2. Hides `#kimi-webbridge-agent-visuals` around each CDP capture so the
 *      extension's takeover glow border never bleeds into screenshots.
 *   3. Locks viewport geometry via CDP `Emulation.setDeviceMetricsOverride`
 *      and captures exact element bounds (no sidebar, no post-crop script).
 *   4. Captures zh + en pairs (`token-usage`, `settings-usage`, `usage-tab`),
 *      restores the original UI locale, and closes only its temporary tab.
 *
 * Usage:
 *   node scripts/capture-readme-shots.mjs
 *   node scripts/capture-readme-shots.mjs --only usage-tab --lang zh
 *   node scripts/capture-readme-shots.mjs --url http://127.0.0.1:3080/ --session-id <id>
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO_FROZEN_NOW_ISO, buildDemoResponderSource } from './demo-fixture.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const OUT_DIR = path.join(REPO_ROOT, 'docs', 'images')

const KIMI_BASE = process.env.KIMI_WEBBRIDGE_URL || 'http://127.0.0.1:10086'
const SESSION_NAME = 'dsh-token-usage-readme-shots'

/** Project names explicitly approved to remain visible in public README shots. */
const PUBLIC_PROJECTS = [
  'dsh-token-usage',
  'dsh-session-tools',
  'deepseek-harness',
  'dsh-worktree',
  'dsh-claude-style',
  'magpie',
  'model-price-table',
  'dsh-lark',
  'ai-test',
]

const ALL_SHOTS = ['annual-report', 'bill-share', 'token-usage', 'settings-usage', 'usage-tab', 'pricing-table', 'peak-pricing', 'composer-pill']

function parseArgs(argv) {
  const opts = {
    url: '',
    only: [...ALL_SHOTS],
    langs: ['zh', 'en'],
    sessionId: '',
    width: 1660,
    dpr: 1.5,
    demo: true,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i]
    else if (a === '--real') opts.demo = false
    else if (a === '--demo') opts.demo = true
    else if (a === '--only' && argv[i + 1]) {
      opts.only = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    } else if (a === '--lang' && argv[i + 1]) {
      const v = argv[++i].trim().toLowerCase()
      opts.langs = v === 'both' ? ['zh', 'en'] : v.split(',').map(s => s.trim()).filter(Boolean)
    } else if (a === '--session-id' && argv[i + 1]) opts.sessionId = argv[++i]
    else if (a === '--width' && argv[i + 1]) opts.width = Number(argv[++i]) || 1660
    else if (a === '--dpr' && argv[i + 1]) {
      const n = Number(argv[++i])
      opts.dpr = Number.isFinite(n) && n >= 0 ? n : 1.5
    }
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/capture-readme-shots.mjs [--demo|--real] [--url <dsh-web-url>] [--only annual-report,bill-share,token-usage,settings-usage,usage-tab,pricing-table,peak-pricing,composer-pill] [--lang zh|en|both] [--session-id <id>] [--width 1660] [--dpr 1.5]')
      process.exit(0)
    }
  }
  return opts
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

async function kimiStatus() {
  const r = await fetch(`${KIMI_BASE}/status`, { signal: AbortSignal.timeout(8000) })
  return r.json()
}

async function kimiCmd(action, args = {}, tabId) {
  const body = { action, args: tabId ? { ...args, tabId } : args, session: SESSION_NAME }
  let r
  try {
    r = await fetch(`${KIMI_BASE}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35000),
    })
  } catch (err) {
    throw new Error(`Kimi command ${action}(${args.method || ''}) timed out or failed: ${err.message}`)
  }
  const json = await r.json()
  if (!json.ok) {
    throw new Error(`Kimi command ${action} failed: ${json.error?.code || ''} ${json.error?.message || JSON.stringify(json)}`)
  }
  return json.data
}

async function evalJs(code, tabId) {
  const res = await kimiCmd('evaluate', { code }, tabId)
  return res?.value
}

async function cdp(method, params = {}, tabId) {
  return kimiCmd('cdp', { method, params }, tabId)
}

/**
 * Build the idempotent in-page fetch & optional clock interceptor.
 * - In `--demo` mode: serves deterministic, self-consistent DeepSeek V4
 *   peak/off-peak + context-health payloads from `./demo-fixture.mjs` and lets
 *   the script lock `Date.now` / `new Date()` without touching timers.
 * - In `--real` mode: preserves real usage while masking sensitive names/paths.
 */
function buildFetchSanitizerSource(options = { demo: true }) {
  const demoSource = options.demo ? buildDemoResponderSource() : ''
  const initialFrozenMs = options.demo ? Date.parse(DEMO_FROZEN_NOW_ISO) : null
  return `(() => {
    const PUBLIC = new Set(${JSON.stringify(PUBLIC_PROJECTS)});
    const MASK = '••••••';
    const DIR_MASK = '~/.dsh/token-usage';

    // Patch Date only for wall-clock reads when window.__dshDemoNowMs is a finite number.
    if (!window.__dshOrigDate) {
      const OrigDate = window.Date;
      window.__dshOrigDate = OrigDate;
      function PatchedDate(...args) {
        if (new.target) {
          if (args.length === 0 && typeof window.__dshDemoNowMs === 'number') {
            return new OrigDate(window.__dshDemoNowMs);
          }
          return new OrigDate(...args);
        }
        return args.length === 0 && typeof window.__dshDemoNowMs === 'number'
          ? new OrigDate(window.__dshDemoNowMs).toString()
          : OrigDate(...args);
      }
      PatchedDate.prototype = OrigDate.prototype;
      Object.setPrototypeOf(PatchedDate, OrigDate);
      PatchedDate.now = () => (typeof window.__dshDemoNowMs === 'number' ? window.__dshDemoNowMs : OrigDate.now());
      PatchedDate.UTC = OrigDate.UTC;
      PatchedDate.parse = OrigDate.parse;
      window.Date = PatchedDate;
    }
    window.__dshDemoNowMs = ${initialFrozenMs === null ? 'undefined' : String(initialFrozenMs)};

    ${demoSource}
    if (${Boolean(options.demo)}) {
      window.__dshCreateDemoResponder = createDemoResponder;
      if (!window.__dshDemoResponder) {
        window.__dshDemoResponder = createDemoResponder(window.__dshDemoSessionId || undefined);
      }
    } else {
      window.__dshDemoResponder = null;
    }

    function maskProjectName(name) {
      if (!name || typeof name !== 'string') return name;
      return PUBLIC.has(name) ? name : MASK;
    }

    function maskCwd(cwd) {
      if (!cwd || typeof cwd !== 'string') return cwd;
      const seg = cwd.split(/[\\\\/]/).filter(Boolean).pop() || '';
      if (!seg) return '';
      return PUBLIC.has(seg) ? ('~/workspace/' + seg) : ('~/workspace/' + MASK);
    }

    function sanitizeContextHealth(ch) {
      if (!ch || typeof ch !== 'object') return;
      if (Array.isArray(ch.staleTools)) {
        for (const item of ch.staleTools) {
          if (item && typeof item === 'object' && 'targetSummary' in item) {
            item.targetSummary = DIR_MASK;
          }
        }
      }
      if (Array.isArray(ch.compactionEvents)) {
        for (const ev of ch.compactionEvents) {
          if (ev && Array.isArray(ev.faultFiles)) {
            ev.faultFiles = ev.faultFiles.map(() => DIR_MASK);
          }
        }
      }
    }

    function sanitizePayload(data) {
      if (!data || typeof data !== 'object') return data;
      if (typeof data.dataDir === 'string' && data.dataDir) {
        data.dataDir = DIR_MASK;
      }
      if (Array.isArray(data.projectRows)) {
        for (const row of data.projectRows) {
          if (row && typeof row.name === 'string') {
            row.name = maskProjectName(row.name);
          }
        }
      }
      if (Array.isArray(data.sessionRows)) {
        for (const row of data.sessionRows) {
          if (!row || typeof row !== 'object') continue;
          if ('title' in row) row.title = MASK;
          if (typeof row.cwd === 'string') row.cwd = maskCwd(row.cwd);
          if (row.contextHealth) sanitizeContextHealth(row.contextHealth);
        }
      }
      if (Array.isArray(data.children)) {
        for (const child of data.children) {
          if (child && typeof child === 'object') {
            if ('title' in child) child.title = MASK;
            if ('cwd' in child && typeof child.cwd === 'string') child.cwd = maskCwd(child.cwd);
          }
        }
      }
      if (data.contextHealth) sanitizeContextHealth(data.contextHealth);
      if (data.topProject && typeof data.topProject === 'object' && typeof data.topProject.name === 'string') {
        data.topProject.name = maskProjectName(data.topProject.name);
      }
      return data;
    }

    if (!window.__dshReadmeShotOrigFetch) {
      window.__dshReadmeShotOrigFetch = window.fetch.bind(window);
    }
    window.__dshReadmeShotSanitizeEnabled = true;

    if (!window.__dshReadmeShotFetchPatched) {
      window.__dshReadmeShotFetchPatched = true;
      const orig = window.__dshReadmeShotOrigFetch;
      window.fetch = async function patchedFetch(input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (window.__dshReadmeShotSanitizeEnabled && window.__dshDemoResponder && url.includes('/token-usage/stats')) {
          try {
            const payload = window.__dshDemoResponder.handleStats(url);
            return new Response(JSON.stringify(payload), {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': 'application/json' },
            });
          } catch {}
        }
        if (window.__dshReadmeShotSanitizeEnabled && window.__dshDemoResponder && /\\/token-usage\\/annual-report(?:\\?|$)/.test(url)) {
          try {
            const payload = window.__dshDemoResponder.handleAnnualReport(url);
            return new Response(JSON.stringify(payload), {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': 'application/json' },
            });
          } catch {}
        }
        if (window.__dshReadmeShotSanitizeEnabled && window.__dshDemoResponder && /\\/token-usage\\/bill-share(?:\\?|$)/.test(url)) {
          try {
            const payload = window.__dshDemoResponder.handleBillShare(url);
            return new Response(JSON.stringify(payload), {
              status: 200,
              statusText: 'OK',
              headers: { 'Content-Type': 'application/json' },
            });
          } catch {}
        }
        const res = await orig(input, init);
        if (!window.__dshReadmeShotSanitizeEnabled || !/\\/token-usage\\/(?:stats|bill-share)(?:\\?|$)/.test(url)) {
          return res;
        }
        try {
          const clone = res.clone();
          const ct = clone.headers.get('content-type') || '';
          if (!ct.includes('application/json')) return res;
          const json = await clone.json();
          sanitizePayload(json);
          const headers = new Headers(res.headers);
          headers.delete('content-length');
          return new Response(JSON.stringify(json), {
            status: res.status,
            statusText: res.statusText,
            headers,
          });
        } catch {
          return res;
        }
      };
    }
    return true;
  })()`
}

/**
 * Pick a clean, zero-subagent local host session shell in `--demo` mode so
 * clicking it opens a genuine conversation tab whose `UsageView` and `CostPill`
 * consume the injected demo fixture without exposing any subagent titles.
 */
async function pickDemoHostSession(tabId, preferredId) {
  return evalJs(`(async () => {
    const rawFetch = window.__dshReadmeShotOrigFetch || window.fetch.bind(window);
    const fmt = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const OrigDate = window.__dshOrigDate || window.Date;
    const today = new OrigDate();
    const from90 = new OrigDate(today.getTime() - 89 * 86400000);
    const res = await rawFetch('/token-usage/stats?from=' + fmt(from90) + '&to=' + fmt(today));
    const summary = await res.json();
    const rows = summary.sessionRows || [];
    const pick = (${JSON.stringify(preferredId)} && rows.find(r => r.sessionId === ${JSON.stringify(preferredId)}))
      || rows.find(r => !(r.childCount > 0) && (r.totals?.requests || 0) > 0)
      || rows.find(r => !(r.childCount > 0))
      || rows[0];
    if (!pick) return null;
    window.__dshDemoSessionId = pick.sessionId;
    if (window.__dshCreateDemoResponder) {
      window.__dshDemoResponder = window.__dshCreateDemoResponder(pick.sessionId);
    }
    return { sessionId: pick.sessionId, childCount: pick.childCount || 0 };
  })()`, tabId)
}

/**
 * Pick the best session for `usage-tab` showcasing:
 * - request sequence with balanced bar count (30..120)
 * - auxiliary calls (shows the "With aux (N)" toggle + diamond markers)
 * - multiple models (shows the interactive bottom Model Mix band)
 * - contextHealth available (shows the Context Health card + Auto-compact formula popover)
 */
async function pickGoldenSession(tabId, preferredId) {
  return evalJs(`(async () => {
    const rawFetch = window.__dshReadmeShotOrigFetch || window.fetch.bind(window);
    const today = new Date();
    const fmt = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const from30 = new Date(today.getTime() - 29 * 86400000);
    const res = await rawFetch('/token-usage/stats?from=' + fmt(from30) + '&to=' + fmt(today));
    const summary = await res.json();
    const rows = summary.sessionRows || [];

    if (${JSON.stringify(preferredId)}) {
      const idx = rows.findIndex(r => r.sessionId === ${JSON.stringify(preferredId)});
      return { sessionId: ${JSON.stringify(preferredId)}, costRankIndex: idx };
    }

    // Sort a copy by cost descending (matches default Dashboard session card sort)
    const byCost = [...rows].sort((a, b) => (b.cost || 0) - (a.cost || 0));
    let best = null;
    for (let i = 0; i < Math.min(byCost.length, 25); i++) {
      const row = byCost[i];
      const r2 = await rawFetch('/token-usage/stats?root=' + encodeURIComponent(row.sessionId) + '&scope=session&fields=session');
      const d2 = await r2.json();
      const seqLen = (d2.requestSequence || []).length;
      const mainSeqLen = (d2.mainRequestSequence || []).length;
      const hasAuxToggle = mainSeqLen > 0 && seqLen > mainSeqLen;
      const modelCount = (d2.byModel || []).length;
      const hasCH = Boolean(d2.contextHealth && d2.contextHealth.level);
      const hasStale = (d2.contextHealth?.staleTools || []).length > 0;
      const isPriced = (d2.totalCost || 0) > 0;

      let score = 0;
      if (hasCH) score += 50;
      if (hasAuxToggle) score += 40;
      if (modelCount >= 2) score += 30;
      if (hasStale) score += 15;
      if (isPriced) score += 10;
      if (seqLen >= 25 && seqLen <= 120) score += 20;
      else if (seqLen >= 10) score += 8;
      if (d2.contextHealth?.level === 'warn') score += 8;

      if (!best || score > best.score) {
        best = {
          sessionId: row.sessionId,
          costRankIndex: i,
          score,
          seqLen,
          mainSeqLen,
          modelCount,
          hasCH,
          chLevel: d2.contextHealth?.level || null,
        };
      }
    }
    return best;
  })()`, tabId)
}

/**
 * Pick the best real session showcasing DeepSeek peak/off-peak billing:
 * prefers a session with both peak and off-peak cost (crossing a boundary so
 * stacked dual-color bars + Peak XX% pill + Off-peak savings popover all appear).
 */
async function pickPeakSession(tabId) {
  return evalJs(`(async () => {
    const rawFetch = window.__dshReadmeShotOrigFetch || window.fetch.bind(window);
    const today = new Date();
    const fmt = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const res = await rawFetch('/token-usage/stats?from=2026-01-01&to=' + fmt(today));
    const all = await res.json();
    const peakDays = (all.byDay || []).filter(d => (d.peakCost || 0) > 0).sort((a, b) => (b.peakCost || 0) - (a.peakCost || 0));
    let best = null;
    for (const dayRow of peakDays.slice(0, 6)) {
      const dr = await rawFetch('/token-usage/stats?from=' + dayRow.day + '&to=' + dayRow.day);
      const ds = await dr.json();
      for (const row of (ds.sessionRows || []).slice(0, 12)) {
        const sr = await rawFetch('/token-usage/stats?root=' + encodeURIComponent(row.sessionId) + '&scope=session&fields=session');
        const sd = await sr.json();
        const pb = sd.peakBreakdown;
        if (!pb || !(pb.peakCost > 0)) continue;
        const hasMixed = pb.offPeakCost > 0;
        const seriesCount = (sd.requestSeries || []).length;
        const score = (hasMixed ? 60 : 20)
          + (pb.offPeakSaving > 0 ? 30 : 0)
          + Math.min(seriesCount * 4, 24)
          + Math.min(pb.peakRequests || 0, 20);
        if (!best || score > best.score) {
          best = {
            sessionId: row.sessionId,
            day: dayRow.day,
            score,
            totalCost: sd.totalCost,
            peakCost: pb.peakCost,
            offPeakCost: pb.offPeakCost,
            offPeakSaving: pb.offPeakSaving,
            models: (sd.byModel || []).map(m => m.model),
          };
        }
      }
    }
    return best;
  })()`, tabId)
}

async function detectCurrentLocale(tabId) {
  return evalJs(`(() => {
    const lang = (document.documentElement.lang || '').toLowerCase();
    if (lang.startsWith('zh')) return 'zh';
    if (lang.startsWith('en')) return 'en';
    const txt = document.body.innerText || '';
    if (txt.includes('用量分析') || txt.includes('新会话') || txt.includes('插件')) return 'zh';
    return 'en';
  })()`, tabId)
}

async function clickByText(texts, rootSelector, tabId) {
  return evalJs(`(() => {
    const targets = ${JSON.stringify(texts)};
    const root = ${JSON.stringify(rootSelector)} ? document.querySelector(${JSON.stringify(rootSelector)}) : document;
    if (!root) return { ok: false, reason: 'no-root' };
    const els = [...root.querySelectorAll('button, [role="tab"], [role="menuitem"], [role="option"], a')];
    for (const target of targets) {
      const hit = els.find(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        const aria = (el.getAttribute('aria-label') || '').trim();
        return t === target || aria === target;
      });
      if (hit) {
        hit.click();
        return { ok: true, matched: target };
      }
    }
    for (const target of targets) {
      const hit = els.find(el => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
        return t.startsWith(target);
      });
      if (hit) {
        hit.click();
        return { ok: true, matched: target, prefix: true };
      }
    }
    return { ok: false, reason: 'not-found', targets };
  })()`, tabId)
}

async function waitForCondition(fnExpr, timeoutMs = 8000, tabId) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await evalJs(`(() => { try { return Boolean(${fnExpr}); } catch { return false; } })()`, tabId)
    if (ok) return true
    await sleep(180)
  }
  return false
}

async function openSettingsDialog(tabId) {
  const already = await evalJs(`Boolean(document.querySelector('[role="dialog"]'))`, tabId)
  if (already) return

  // Click account menu at bottom-left sidebar, then click "设置Ctrl+Alt+," / "SettingsCtrl+Alt+,"
  await evalJs(`(() => {
    const btn = document.querySelector('button[aria-label="账号菜单"], button[aria-label="Account menu"]');
    if (btn) btn.click();
  })()`, tabId)
  await waitForCondition(`Boolean(document.querySelector('[role="menuitem"]'))`, 3000, tabId)
  const clicked = await clickByText(['设置', 'Settings'], null, tabId)
  if (!clicked?.ok) throw new Error('Failed to click Settings menuitem')
  const opened = await waitForCondition(`Boolean(document.querySelector('[role="dialog"]'))`, 4000, tabId)
  if (!opened) throw new Error('Failed to open Settings dialog')
}

async function closeSettingsDialog(tabId) {
  const open = await evalJs(`Boolean(document.querySelector('[role="dialog"]'))`, tabId)
  if (!open) return
  await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const closeBtn = dlg?.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
    if (closeBtn) closeBtn.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  })()`, tabId)
  await waitForCondition(`!document.querySelector('[role="dialog"]')`, 3000, tabId)
}

async function switchLocale(targetLang, tabId) {
  const cur = await detectCurrentLocale(tabId)
  if (cur === targetLang) return

  // Dismiss any pinned body-portal popover (e.g. Auto-compact threshold formula)
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`, tabId)
  await sleep(150)

  await openSettingsDialog(tabId)
  await clickByText(['通用设置', 'General'], '[role="dialog"]', tabId)
  await sleep(300)

  // Click the language menu trigger inside General settings
  const clicked = await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return false;
    const triggers = [...dlg.querySelectorAll('button[aria-haspopup="menu"]')];
    const langBtn = triggers.find(b => /中文|English|日本語|Español|Français|Deutsch/i.test(b.textContent || ''));
    if (!langBtn) return false;
    langBtn.click();
    return true;
  })()`, tabId)
  if (!clicked) throw new Error('Could not find language dropdown in General settings')

  await sleep(250)
  const labelTargets = targetLang === 'en' ? ['English'] : ['中文', '简体中文']
  const picked = await clickByText(labelTargets, null, tabId)
  if (!picked?.ok) throw new Error(`Could not pick locale option ${labelTargets.join('/')}`)

  await waitForCondition(
    targetLang === 'en'
      ? `(document.documentElement.lang || '').toLowerCase().startsWith('en')`
      : `(document.documentElement.lang || '').toLowerCase().startsWith('zh')`,
    5000,
    tabId,
  )
  await closeSettingsDialog(tabId)
  await sleep(350)
}

async function setKimiOverlayHidden(hidden, tabId) {
  await evalJs(`(() => {
    const el = document.getElementById('kimi-webbridge-agent-visuals');
    if (!el) return;
    if (${Boolean(hidden)}) {
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
    } else {
      el.style.removeProperty('display');
      el.style.removeProperty('visibility');
    }
  })()`, tabId)
}

/**
 * Collapse or expand the host left sidebar using its real `[data-sidebar-toggle]`
 * / `[data-sidebar-opener]` controls and wait until `[data-sidebar-animating]` settles.
 */
async function setSidebarCollapsed(collapsed, tabId) {
  await evalJs(`(async () => {
    const isExpanded = () => Boolean(document.querySelector('[data-sidebar-scrollport]'));
    const wantCollapsed = ${Boolean(collapsed)};
    if (wantCollapsed && !isExpanded()) return;
    if (!wantCollapsed && isExpanded()) return;
    const toggleBtn = document.querySelector('button[data-sidebar-toggle], button[data-sidebar-opener]')
      || document.querySelector('button[aria-label*="侧边栏"], button[aria-label*="侧栏"], button[aria-label*="sidebar" i]');
    if (toggleBtn) {
      toggleBtn.click();
      await new Promise(r => setTimeout(r, 380));
    }
  })()`, tabId)
  await waitForCondition(`!document.querySelector('[data-sidebar-animating]')`, 3000, tabId)
  await sleep(120)
}

/**
 * Measure the trailing X boundary of the host sidebar (works for both wide
 * expanded sidebar and narrow 56px collapsed rail).
 */
async function getSidebarRightEdge(tabId) {
  return evalJs(`(() => {
    const scrollport = document.querySelector('[data-sidebar-scrollport]');
    const toggle = document.querySelector('button[data-sidebar-toggle]');
    const nav = document.querySelector('nav[aria-label]');
    let col = scrollport || nav || toggle;
    while (col && col.parentElement && col.parentElement !== document.body) {
      const parentStyle = getComputedStyle(col.parentElement);
      const r = col.getBoundingClientRect();
      // The sidebar column sits alongside the main pane in the root grid/flex container
      if (parentStyle.display.includes('grid') || (parentStyle.display.includes('flex') && col.parentElement.getBoundingClientRect().width > window.innerWidth - 40)) {
        if (r.left <= 4 && r.height > window.innerHeight * 0.6 && r.width < 420) {
          return r.right;
        }
      }
      col = col.parentElement;
    }
    const anchor = toggle || nav;
    if (!anchor) return 0;
    const ar = anchor.getBoundingClientRect();
    return ar.right > 0 && ar.right < 420 ? ar.right : 0;
  })()`, tabId)
}

/**
 * Capture a clip region via CDP Page.captureScreenshot with the Kimi glow
 * border hidden and optional sidebar guard. CDP clips always use CSS viewport
 * pixels when `Emulation.setDeviceMetricsOverride` is active (scale: 1).
 */
async function captureClipPng(clip, outPath, tabId, options = {}) {
  const { requireAfterSidebar = false } = options
  try {
    await cdp('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }, tabId)
  } catch {}
  if (requireAfterSidebar) {
    const sidebarRight = await getSidebarRightEdge(tabId)
    if (sidebarRight > 0 && clip.x < sidebarRight - 2) {
      throw new Error(`Refusing capture for ${path.basename(outPath)}: clip.x (${clip.x.toFixed(1)}) overlaps sidebar right (${sidebarRight.toFixed(1)})`)
    }
  }
  await setKimiOverlayHidden(true, tabId)
  await sleep(160)
  try {
    const exactClip = {
      x: Math.max(0, Math.floor(clip.x)),
      y: Math.max(0, Math.floor(clip.y)),
      width: Math.ceil(clip.width),
      height: Math.ceil(clip.height),
      scale: 1,
    }
    const params = {
      format: 'png',
      fromSurface: true,
      clip: exactClip,
    }
    let res
    try {
      res = await cdp('Page.captureScreenshot', params, tabId)
    } catch {
      await sleep(300)
      res = await cdp('Page.captureScreenshot', params, tabId)
    }
    const b64 = res?.data || res?.result?.data
    if (!b64) throw new Error(`CDP captureScreenshot returned no image data: ${JSON.stringify(Object.keys(res || {}))}`)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'))
    const kb = Math.round(fs.statSync(outPath).size / 1024)
    console.log(`  [saved] ${path.relative(REPO_ROOT, outPath)} (${exactClip.width}x${exactClip.height}, ${kb} KB)`)
  } finally {
    await setKimiOverlayHidden(false, tabId)
  }
}

/**
 * Set viewport override to a clean fixed desktop size.
 */
async function setViewport(width, height, dpr, tabId) {
  await cdp('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: false,
  }, tabId)
  await sleep(200)
}

async function setDemoClock(epochMs, tabId) {
  await evalJs(`window.__dshDemoNowMs = ${epochMs === null || epochMs === undefined ? 'undefined' : String(epochMs)}; true`, tabId)
}

/**
 * Replace the host-rendered conversation header title with a clean public label
 * in demo mode (or privacy mask in real mode) and optionally mask any visible
 * subagent rows if present.
 */
async function setConversationHeaderTitle(labelText, tabId) {
  await evalJs(`(() => {
    const LABEL = ${JSON.stringify(labelText)};
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    const tabBtn = [...document.querySelectorAll('button, [role="tab"]')].find(e => /^(用量|Usage|对话|Chat)$/.test((e.textContent || '').trim()));
    const minLeft = tabBtn ? tabBtn.getBoundingClientRect().left - 4 : 200;
    const headerCandidates = [...document.querySelectorAll('header *, [class*="header"] *, [class*="topBar"] *, [class*="title"]')]
      .filter(el => {
        if (el.children.length > 0) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height === 0 || r.top > 52 || r.left < minLeft) return false;
        const t = (el.textContent || '').trim();
        if (!t || /^(标准模式|Standard|对话|轨迹|用量|Chat|Trajectory|Usage|Agent|Plan|Fast)$/i.test(t)) return false;
        return true;
      });
    if (headerCandidates[0]) {
      headerCandidates[0].textContent = LABEL;
    }

    if (overlay) {
      for (const td of overlay.querySelectorAll('tbody tr td:first-child')) {
        const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const s = (node.nodeValue || '').trim();
          if (s && !/^(本会话|子会话|团队模式|一次性|可持续|This session|Subagent|Team|One-shot|Continuable|无子会话|No subagents)$/.test(s) && !/^含 \d+/.test(s)) {
            node.nodeValue = '••••••';
            break;
          }
        }
      }
    }
  })()`, tabId)
}

/**
 * Open a conversation session from the Usage Analytics Sessions card by
 * Ctrl+Clicking `[data-session-row="<sessionId>"] button`.
 */
async function openSessionFromDashboard(sessionId, tabId) {
  await setSidebarCollapsed(false, tabId)
  await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  await waitForCondition(
    `(document.body.innerText || '').includes('~/.dsh/token-usage')`,
    8000,
    tabId,
  )

  await evalJs(`(async () => {
    const rangeBtn = [...document.querySelectorAll('button')].find(b => /^(1d|7d|30d|自定义|Custom)$/.test((b.textContent || '').trim()));
    if (rangeBtn && (rangeBtn.textContent || '').trim() !== '30d') {
      rangeBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], button')].find(e => (e.textContent || '').trim() === '30d');
      if (opt) opt.click();
    }
  })()`, tabId)
  await sleep(450)

  const opened = await evalJs(`(async () => {
    const sid = ${JSON.stringify(sessionId || '')};
    const row = (sid && document.querySelector('[data-session-row="' + CSS.escape(sid) + '"]'))
      || document.querySelector('[data-session-row]');
    if (!row) return { ok: false, reason: 'no-data-session-row', sid };
    const btn = row.querySelector('button');
    if (!btn) return { ok: false, reason: 'no-row-button', sid };

    row.scrollIntoView({ block: 'center' });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true, bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await new Promise(r => setTimeout(r, 80));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft', ctrlKey: false, bubbles: true }));
    return { ok: true, sid: row.getAttribute('data-session-row') };
  })()`, tabId)

  if (!opened?.ok) {
    throw new Error(`Failed to open session from dashboard: ${JSON.stringify(opened)}`)
  }
  await waitForCondition(
    `[...document.querySelectorAll('button, [role="tab"]')].some(e => /^(用量|Usage)$/.test((e.textContent || '').trim()))`,
    6000,
    tabId,
  )
}

/**
 * Shot 1: Dedicated sidebar "Usage Analytics / 用量分析" full dashboard.
 */
async function captureTokenUsage(lang, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 980, opts.dpr, tabId)
  await setSidebarCollapsed(false, tabId)

  let usageOpened = await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  if (!usageOpened?.ok) {
    // When "Usage Analytics" is not pinned to the sidebar, open the "More" menu first.
    await clickByText(['更多', 'More'], null, tabId)
    await sleep(200)
    usageOpened = await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  }
  if (!usageOpened?.ok) throw new Error('Could not open Usage Analytics')
  await waitForCondition(
    `(document.body.innerText || '').includes('~/.dsh/token-usage') && document.querySelectorAll('svg').length > 3`,
    8000,
    tabId,
  )

  // Ensure 30d range is selected (if not already 30d)
  await evalJs(`(async () => {
    const triggers = [...document.querySelectorAll('button')];
    const rangeBtn = triggers.find(b => /^(1d|7d|30d|自定义|Custom)$/.test((b.textContent || '').trim()));
    if (rangeBtn && (rangeBtn.textContent || '').trim() !== '30d') {
      rangeBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], button')].find(e => (e.textContent || '').trim() === '30d');
      if (opt) opt.click();
    }
  })()`, tabId)
  await sleep(500)

  // Keep the sidebar in steady expanded width (avoid CSS slide transition jitter);
  // the clip anchors at scroller.left so the sidebar never enters the frame.
  await setSidebarCollapsed(false, tabId)
  await sleep(500)

  const layout = await evalJs(`(() => {
    const sp = document.querySelector('[data-sidebar-scrollport]');
    const aside = sp?.closest('aside') || document.querySelector('aside');
    const sbRight = aside ? aside.getBoundingClientRect().right : 48;
    const h = [...document.querySelectorAll('h1,h2,button,[role="tab"]')].find(el => {
      const t = (el.textContent || '').trim();
      return (t === 'Token 用量' || t === 'Token Usage') && el.getBoundingClientRect().left >= sbRight - 1;
    });
    if (!h) return null;
    let scroller = h.parentElement;
    while (scroller && scroller !== document.body) {
      const s = getComputedStyle(scroller);
      if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) {
        break;
      }
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.body) {
      scroller = h.closest('main') || h.parentElement.parentElement;
    }
    scroller.scrollTop = 0;
    const rect = scroller.getBoundingClientRect();
    const fullH = Math.max(scroller.scrollHeight, Math.ceil(rect.height));
    return { x: rect.left, y: rect.top, width: rect.width, fullH };
  })()`, tabId)

  if (!layout) throw new Error('Could not locate Usage Analytics main column')

  const targetHeight = Math.min(Math.max(layout.fullH + 40, 1000), 2600)
  await setViewport(opts.width, targetHeight, opts.dpr, tabId)
  await sleep(300)

  const clip = await evalJs(`(() => {
    const sp = document.querySelector('[data-sidebar-scrollport]');
    const aside = sp?.closest('aside') || document.querySelector('aside');
    const sbRight = aside ? aside.getBoundingClientRect().right : 48;
    const h = [...document.querySelectorAll('h1,h2,button,[role="tab"]')].find(el => {
      const t = (el.textContent || '').trim();
      return (t === 'Token 用量' || t === 'Token Usage') && el.getBoundingClientRect().left >= sbRight - 1;
    });
    let scroller = h?.parentElement;
    while (scroller && scroller !== document.body) {
      const s = getComputedStyle(scroller);
      const r = scroller.getBoundingClientRect();
      if (r.left >= sbRight - 1 && r.width > 700 && (s.overflowY === 'auto' || s.overflowY === 'scroll' || scroller.tagName === 'MAIN')) {
        break;
      }
      scroller = scroller.parentElement;
    }
    const r = (scroller || h.parentElement).getBoundingClientRect();
    let maxBottom = r.top + 400;
    for (const child of (scroller || h.parentElement).children) {
      const cr = child.getBoundingClientRect();
      if (cr.height > 0 && cr.bottom > maxBottom) maxBottom = cr.bottom;
    }
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: Math.min(maxBottom - r.top + 24, r.height),
    };
  })()`, tabId)

  const file = lang === 'zh' ? 'token-usage_zh.png' : 'token-usage.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId, { requireAfterSidebar: true })
  await setSidebarCollapsed(false, tabId)
}

/**
 * Seasonal annual report fan deck. Demo mode only: the yearly payload comes
 * from the deterministic, privacy-safe fixture and never from real usage.
 */
async function captureAnnualReport(lang, opts, tabId) {
  if (!opts.demo) throw new Error('annual-report shot is demo-only; run without --real')

  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 840, opts.dpr, tabId)
  await setSidebarCollapsed(false, tabId)
  await setDemoClock(Date.parse(DEMO_FROZEN_NOW_ISO), tabId)

  await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  const buttonReady = await waitForCondition(
    `Boolean(document.querySelector('[data-annual-year="2026"]'))`,
    10000,
    tabId,
  )
  if (!buttonReady) throw new Error('Annual report entry button did not appear')

  const opened = await evalJs(`(() => {
    const btn = document.querySelector('[data-annual-year="2026"]');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`)
  if (!opened) throw new Error('Could not open annual report modal')

  const ready = await waitForCondition(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    return Boolean(dlg) && dlg.querySelectorAll('article').length >= 4;
  })()`, 10000, tabId)
  if (!ready) throw new Error('Annual report fan deck did not render')

  await sleep(900)

  // The modal's translucent backdrop lets the dashboard (and its text) bleed
  // through the header and footer. Hide every sibling subtree under <body>
  // while capturing, then restore it before closing the modal.
  await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (!dlg) return;
    let top = dlg;
    while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
    window.__dshAnnualHiddenSiblings = [];
    if (top.parentElement === document.body) {
      for (const el of document.body.children) {
        if (el === top || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
        window.__dshAnnualHiddenSiblings.push([el, el.style.visibility]);
        el.style.visibility = 'hidden';
      }
    }
  })()`)

  const clip = await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    return { x: r.left - 1, y: r.top - 1, width: r.width + 2, height: r.height + 2 };
  })()`)
  if (!clip) throw new Error('Could not measure annual report modal')

  const file = lang === 'zh' ? 'annual-report_zh.png' : 'annual-report.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId)

  await evalJs(`(() => {
    for (const [el, visibility] of window.__dshAnnualHiddenSiblings || []) el.style.visibility = visibility;
    window.__dshAnnualHiddenSiblings = [];
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    const close = dlg && [...dlg.querySelectorAll('button')].find(b =>
      /^(关闭年度报告|Close annual report)$/.test((b.getAttribute('aria-label') || '').trim()));
    if (close) close.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  })()`)
  await waitForCondition(`!document.querySelector('[role="dialog"][aria-modal="true"]')`, 3000, tabId)
  await setSidebarCollapsed(false, tabId)
}

/**
 * Range bill-share dialog: 30-day filter carried from the dashboard through
 * Export → Create bill share image, with the deterministic demo snapshot and
 * the backdrop isolated from the page behind it.
 */
async function captureBillShare(lang, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 1260, opts.dpr, tabId)
  await setSidebarCollapsed(false, tabId)
  await setDemoClock(Date.parse(DEMO_FROZEN_NOW_ISO), tabId)

  let shareUsageOpened = await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  if (!shareUsageOpened?.ok) {
    // When "Usage Analytics" is not pinned to the sidebar, open the "More" menu first.
    await clickByText(['更多', 'More'], null, tabId)
    await sleep(200)
    shareUsageOpened = await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  }
  if (!shareUsageOpened?.ok) throw new Error('Could not open Usage Analytics')
  const shareUsageReady = await waitForCondition(
    `(document.body.innerText || '').includes('~/.dsh/token-usage') && document.querySelectorAll('svg').length > 3`,
    8000,
    tabId,
  )
  if (!shareUsageReady) throw new Error('Usage Analytics did not load for bill-share capture')

  // Match the dashboard shot's 30d filter so the dialog opens on Near 30 days.
  await evalJs(`(async () => {
    const triggers = [...document.querySelectorAll('button')];
    const rangeBtn = triggers.find(b => /^(1d|7d|30d|自定义|Custom)$/.test((b.textContent || '').trim()));
    if (rangeBtn && (rangeBtn.textContent || '').trim() !== '30d') {
      rangeBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], button')].find(e => (e.textContent || '').trim() === '30d');
      if (opt) opt.click();
    }
  })()`, tabId)
  await sleep(700)

  const menuClicked = await clickByText(['导出', 'Export'], null, tabId)
  if (!menuClicked?.ok) throw new Error('Could not open the export menu for bill-share capture')
  await waitForCondition(`Boolean(document.querySelector('[role="menu"]'))`, 3000, tabId)
  const shareClicked = await clickByText(['生成账单分享图', 'Create bill share image'], null, tabId)
  if (!shareClicked?.ok) throw new Error('Could not click Create bill share image')
  const ready = await waitForCondition(
    `Boolean(document.querySelector('[role="dialog"][aria-modal="true"] [aria-busy="false"] svg'))`,
    10000,
    tabId,
  )
  if (!ready) throw new Error('Bill share preview did not render')
  await sleep(600)

  // Isolate the dialog from the dashboard text showing through the translucent backdrop.
  await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (!dlg) return;
    let top = dlg;
    while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
    window.__dshBillShareHiddenSiblings = [];
    if (top.parentElement === document.body) {
      for (const el of document.body.children) {
        if (el === top || el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
        window.__dshBillShareHiddenSiblings.push([el, el.style.visibility]);
        el.style.visibility = 'hidden';
      }
    }
    const scrollBox = dlg.parentElement;
    if (scrollBox) scrollBox.scrollTop = 0;
  })()`, tabId)
  await sleep(200)

  const clip = await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    const pad = 24;
    return {
      x: Math.max(0, r.left - pad),
      y: Math.max(0, r.top - pad),
      width: r.width + pad * 2,
      height: r.height + pad * 2,
    };
  })()`, tabId)
  if (!clip) throw new Error('Could not measure the bill-share dialog')

  const file = lang === 'zh' ? 'bill-share_zh.png' : 'bill-share.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId)

  await evalJs(`(() => {
    for (const [el, visibility] of window.__dshBillShareHiddenSiblings || []) el.style.visibility = visibility;
    window.__dshBillShareHiddenSiblings = [];
    const dlg = document.querySelector('[role="dialog"][aria-modal="true"]');
    const close = dlg && [...dlg.querySelectorAll('button')].find(b =>
      /^(关闭|Close)$/.test((b.getAttribute('aria-label') || '').trim()));
    if (close) close.click();
  })()`, tabId)
  await waitForCondition(`!document.querySelector('[role="dialog"][aria-modal="true"]')`, 3000, tabId)
  await setSidebarCollapsed(false, tabId)
}

/**
 * Shot 2: Settings -> Token Usage modal (7d + Cost trend with peak/off-peak + By model tab).
 */
async function captureSettingsUsage(lang, opts, tabId) {
  await setViewport(opts.width, 1020, opts.dpr, tabId)
  await openSettingsDialog(tabId)
  await clickByText(['Token 用量', 'Token Usage'], '[role="dialog"]', tabId)
  await waitForCondition(
    `document.querySelector('[role="dialog"]')?.innerText.includes('~/.dsh/token-usage')`,
    8000,
    tabId,
  )

  // Switch quick range to 7d inside dialog
  await evalJs(`(async () => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return;
    const rangeBtn = [...dlg.querySelectorAll('button')].find(b => /^(1d|7d|30d|自定义|Custom)$/.test((b.textContent || '').trim()));
    if (rangeBtn && (rangeBtn.textContent || '').trim() !== '7d') {
      rangeBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], button')].find(e => (e.textContent || '').trim() === '7d');
      if (opt) opt.click();
    }
  })()`, tabId)
  await sleep(400)

  // Show Cost dual-color peak/off-peak bars in Settings when Cost metric is available
  await clickByText(['费用', 'Cost'], '[role="dialog"]', tabId)
  await sleep(250)

  // Switch bottom detail tab to "按模型" / "By model"
  await clickByText(['按模型', 'By model'], '[role="dialog"]', tabId)
  await sleep(350)

  const clip = await evalJs(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    if (!dlg) return null;
    const r = dlg.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  })()`, tabId)
  if (!clip) throw new Error('Could not measure Settings dialog')

  const file = lang === 'zh' ? 'settings-usage_zh.png' : 'settings-usage.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId)
  await closeSettingsDialog(tabId)
}

/**
 * Shot 3: Single-session "Usage / 用量" tab with request-order trend chart,
 * aux toggle, model mix band, live request pool with Peak tags, and
 * Context Health card + anchored Auto-compact line formula popover.
 */
async function captureUsageTab(lang, golden, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 980, opts.dpr, tabId)

  await openSessionFromDashboard(golden?.sessionId, tabId)
  await clickByText(['用量', 'Usage'], null, tabId)

  await waitForCondition(
    `document.querySelector('[data-conversation-composer-overlay]') && ((document.body.innerText || '').includes('最新请求') || (document.body.innerText || '').includes('Latest request'))`,
    8000,
    tabId,
  )
  await sleep(400)

  // Switch trend axis to Request order ("请求序" / "Order") so dense 4-bucket bars shine
  await clickByText(['请求序', 'Order'], '[data-conversation-composer-overlay]', tabId)
  await sleep(250)

  // Keep sidebar steady (no mid-capture transition jitter); clip starts at overlay.left
  await setSidebarCollapsed(false, tabId)
  await sleep(200)

  const headerTitle = opts.demo
    ? (lang === 'zh' ? 'DeepSeek V4 峰谷计费与上下文体检' : 'DeepSeek V4 Peak Pricing & Context Checkup')
    : '••••••'
  await setConversationHeaderTitle(headerTitle, tabId)

  // Expand the second-level composition breakdown ("占用构成" / "Breakdown") so
  // the 5-bucket bar and two-column detail panel are both visible without being
  // occluded by the Auto-compact formula popover.
  await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return false;
    const btn = [...overlay.querySelectorAll('button')].find(b => /^(占用构成|Breakdown)/i.test((b.textContent || '').trim()));
    if (btn && btn.getAttribute('aria-expanded') !== 'true') {
      btn.click();
      return true;
    }
    return false;
  })()`, tabId)
  await sleep(250)

  const fullHeight = await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return 1400;
    overlay.scrollTop = 0;
    const rect = overlay.getBoundingClientRect();
    return Math.ceil(rect.top + overlay.scrollHeight + 28);
  })()`, tabId)

  await setViewport(opts.width, Math.min(Math.max(fullHeight, 1100), 2400), opts.dpr, tabId)
  await sleep(300)

  const clip = await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return null;
    const r = overlay.getBoundingClientRect();
    // Anchor left edge to the host conversation header tabs so wide-pane centering
    // never clips the host conversation title on the top-left.
    const tabBtn = [...document.querySelectorAll('button, [role="tab"]')].find(e => /^(对话|Chat)$/.test((e.textContent || '').trim()));
    const paneLeft = tabBtn ? Math.min(r.left, tabBtn.getBoundingClientRect().left - 18) : r.left;
    let maxBottom = r.top + 500;
    for (const child of overlay.children) {
      const cr = child.getBoundingClientRect();
      if (cr.height > 0 && cr.bottom > maxBottom) maxBottom = cr.bottom;
    }
    return {
      x: paneLeft,
      y: 0,
      width: window.innerWidth - paneLeft,
      height: Math.min(maxBottom + 24, window.innerHeight),
    };
  })()`, tabId)

  if (!clip) throw new Error('Could not measure UsageView column')

  const file = lang === 'zh' ? 'usage-tab_zh.png' : 'usage-tab.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId, { requireAfterSidebar: true })

  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`, tabId)
  await setSidebarCollapsed(false, tabId)
}

/**
 * Shot 4: Pricing table modal filtered to DeepSeek with a V4 peak/off-peak
 * model expanded (weekday windows, holiday exclusion, 2x multiplier, live badge).
 */
async function capturePricingTable(lang, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 1020, opts.dpr, tabId)
  await setSidebarCollapsed(false, tabId)

  // Lock clock to Beijing evening off-peak so DeepSeek V4 rows show Off-peak tag
  // and expanding deepseek-v4.1-flash reveals the "Weekday peak · excl. holidays" slot row.
  const prevFrozen = opts.demo ? Date.parse(DEMO_FROZEN_NOW_ISO) : null
  if (opts.demo) {
    await setDemoClock(Date.parse('2026-12-04T20:30:00+08:00'), tabId)
  }

  try {
    await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
    await waitForCondition(
      `(document.body.innerText || '').includes('~/.dsh/token-usage')`,
      8000,
      tabId,
    )

    const opened = await clickByText(['定价表', 'Pricing'], null, tabId)
    if (!opened?.ok) throw new Error('Failed to click Pricing table button')

    await waitForCondition(
      `Boolean(document.querySelector('dialog[open] input[type="search"]')) && document.querySelectorAll('dialog[open] tbody tr').length > 0`,
      8000,
      tabId,
    )
    await sleep(250)

    await evalJs(`(async () => {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) return;
      const input = dlg.querySelector('input[type="search"]');
      if (input) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'deepseek');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise(r => setTimeout(r, 200));
      const rows = [...dlg.querySelectorAll('tbody tr')];
      const targetRow = rows.find(tr => /deepseek-v4\\.1-flash/i.test(tr.textContent || ''))
        || rows.find(tr => /deepseek-v4/i.test(tr.textContent || ''))
        || rows.find(tr => tr.querySelector('button[aria-expanded]'));
      const expandBtn = targetRow?.querySelector('button[aria-expanded]');
      if (expandBtn && expandBtn.getAttribute('aria-expanded') !== 'true') {
        expandBtn.click();
      }
    })()`, tabId)
    await sleep(350)

    const clip = await evalJs(`(() => {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) return null;
      const r = dlg.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    })()`, tabId)
    if (!clip) throw new Error('Could not measure Pricing table dialog')

    const file = lang === 'zh' ? 'pricing-table_zh.png' : 'pricing-table.png'
    await captureClipPng(clip, path.join(OUT_DIR, file), tabId)

    await evalJs(`(() => {
      const dlg = document.querySelector('dialog[open]');
      if (dlg && typeof dlg.close === 'function') dlg.close();
    })()`, tabId)
    await sleep(200)
  } finally {
    if (opts.demo && prevFrozen !== null) {
      await setDemoClock(prevFrozen, tabId)
    }
  }
}

/**
 * Shot 5: Peak/off-peak billing showcase — Cost mode with Beijing-time peak
 * backdrop bands, dual-color peak/off-peak boundary bars, expanded Peak XX%
 * popover (split + off-peak savings), and model band.
 */
async function capturePeakPricing(lang, peakTarget, opts, tabId) {
  if (!opts.demo && !peakTarget) {
    console.warn('  [skip] peak-pricing: no session with peakCost > 0 found')
    return
  }
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 980, opts.dpr, tabId)

  if (opts.demo) {
    await openSessionFromDashboard(peakTarget?.sessionId, tabId)
  } else {
    await setSidebarCollapsed(false, tabId)
    await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
    await waitForCondition(
      `(document.body.innerText || '').includes('~/.dsh/token-usage')`,
      8000,
      tabId,
    )
    const pickedDay = await evalJs(`(async () => {
      const targetDay = ${JSON.stringify(peakTarget.day)};
      const trigger = document.querySelector('button[aria-label="日期范围"], button[aria-label="Date range"]');
      if (!trigger) return { ok: false, reason: 'no-date-trigger' };
      trigger.click();
      await new Promise(r => setTimeout(r, 180));
      for (let step = 0; step < 24; step++) {
        const cell = document.querySelector('button[aria-label="' + targetDay + '"]');
        if (cell) {
          cell.click();
          await new Promise(r => setTimeout(r, 100));
          cell.click();
          return { ok: true, steps: step };
        }
        const prevBtn = document.querySelector('[role="dialog"] button[aria-label="上个月"], [role="dialog"] button[aria-label="Previous month"]');
        if (!prevBtn) return { ok: false, reason: 'no-prev-month' };
        prevBtn.click();
        await new Promise(r => setTimeout(r, 80));
      }
      return { ok: false, reason: 'day-not-reached', targetDay };
    })()`, tabId)
    if (!pickedDay?.ok) {
      throw new Error(`Failed to pick peak day ${peakTarget.day}: ${JSON.stringify(pickedDay)}`)
    }
    await waitForCondition(
      `Boolean(document.querySelector('[data-session-row="${peakTarget.sessionId}"]'))`,
      8000,
      tabId,
    )
    await sleep(300)
    await openSessionFromDashboard(peakTarget.sessionId, tabId)
  }

  await clickByText(['用量', 'Usage'], null, tabId)
  await waitForCondition(
    `Boolean(document.querySelector('[data-cost-card-with-peak="true"]'))`,
    8000,
    tabId,
  )
  await sleep(350)

  // Switch trend chart to Time axis + Cost metric so Beijing peak backdrop bands & dual-color bars render
  await clickByText(['时间', 'Time'], '[data-conversation-composer-overlay]', tabId)
  await sleep(150)
  await clickByText(['费用', 'Cost'], '[data-conversation-composer-overlay]', tabId)
  await sleep(300)

  await setSidebarCollapsed(false, tabId)
  await sleep(200)

  const headerTitle = opts.demo
    ? (lang === 'zh' ? 'DeepSeek V4 峰谷计费与上下文体检' : 'DeepSeek V4 Peak Pricing & Context Checkup')
    : '••••••'
  await setConversationHeaderTitle(headerTitle, tabId)

  // Click the Peak XX% pill inside the cost card to pin its breakdown & off-peak savings popover
  await evalJs(`(() => {
    const btn = document.querySelector('[data-cost-card-with-peak="true"] button');
    if (btn) btn.click();
  })()`, tabId)
  await sleep(300)

  const clip = await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return null;
    overlay.scrollTop = 0;
    const r = overlay.getBoundingClientRect();
    const tabBtn = [...document.querySelectorAll('button, [role="tab"]')].find(e => /^(对话|Chat)$/.test((e.textContent || '').trim()));
    const paneLeft = tabBtn ? Math.min(r.left, tabBtn.getBoundingClientRect().left - 18) : r.left;
    const modelBand = overlay.querySelector('[data-model-band="true"]');
    const trendSection = modelBand?.closest('section') || overlay.querySelector('section');
    const nextEl = trendSection?.nextElementSibling;
    const tsRect = trendSection ? trendSection.getBoundingClientRect() : null;
    const mbRect = modelBand ? modelBand.getBoundingClientRect() : null;
    const rawBottom = tsRect
      ? tsRect.bottom + 8
      : (mbRect ? mbRect.bottom + 14 : r.top + 460);
    const safeBottom = nextEl
      ? Math.min(rawBottom, nextEl.getBoundingClientRect().top - 2)
      : rawBottom;
    return {
      x: paneLeft,
      y: 0,
      width: window.innerWidth - paneLeft,
      height: Math.min(Math.max(Math.ceil(safeBottom), 380), window.innerHeight),
    };
  })()`, tabId)
  if (!clip) throw new Error('Could not measure peak-pricing frame')

  const file = lang === 'zh' ? 'peak-pricing_zh.png' : 'peak-pricing.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId, { requireAfterSidebar: true })

  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`, tabId)
  await setSidebarCollapsed(false, tabId)
  await sleep(150)
}

/**
 * Shot 6: Composer-dock live peak/off-peak CostPill + expanded countdown &
 * savings breakdown popover captured at Beijing weekday morning peak (10:42).
 */
async function captureComposerPill(lang, hostTarget, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 960, opts.dpr, tabId)
  if (opts.demo) {
    await setDemoClock(Date.parse(DEMO_FROZEN_NOW_ISO), tabId)
  }

  await openSessionFromDashboard(hostTarget?.sessionId, tabId)
  await clickByText(['对话', 'Chat'], null, tabId)
  await sleep(350)

  await setSidebarCollapsed(false, tabId)
  await sleep(200)

  const opened = await evalJs(`(async () => {
    const btns = [...document.querySelectorAll('button[aria-haspopup="dialog"]')];
    const pill = btns.find(b => /[¥￥$]/.test(b.textContent || '') && /峰|谷|Peak|Off-peak/i.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')));
    if (!pill) return { ok: false, reason: 'no-peak-cost-pill', candidates: btns.map(b => b.textContent) };
    pill.click();
    await new Promise(r => setTimeout(r, 450));
    const pop = document.querySelector('[role="dialog"][aria-label="用量明细"], [role="dialog"][aria-label="Usage details"]');
    return { ok: Boolean(pop), pillText: pill.textContent };
  })()`, tabId)

  if (!opened?.ok) {
    console.warn(`  [skip] composer-pill: ${JSON.stringify(opened)}`)
    return
  }

  // Hide every backdrop branch inside the right-hand conversation column (transcript
  // messages, headers, floating overlays) while keeping only the compact status bar
  // around the pill and the usage-details popover untouched.
  const hideStats = await evalJs(`(() => {
    const pop = document.querySelector('[role="dialog"][aria-label="用量明细"], [role="dialog"][aria-label="Usage details"]');
    const btns = [...document.querySelectorAll('button[aria-haspopup="dialog"]')];
    const pill = btns.find(b => /[¥￥$]/.test(b.textContent || '') && /峰|谷|Peak|Off-peak/i.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')));
    if (!pill) { window.__dshHiddenNodes = []; return { hidden: 0, noPill: true }; }

    const pr = pill.getBoundingClientRect();
    let statusBar = pill;
    let cur = pill;
    while (cur && cur.parentElement && cur.parentElement !== document.body) {
      const prt = cur.parentElement.getBoundingClientRect();
      if (prt.height > 72 || prt.top < pr.top - 24) break;
      statusBar = cur.parentElement;
      cur = cur.parentElement;
    }

    const sbScroller = document.querySelector('[data-sidebar-scrollport]');
    const sbRight = sbScroller ? sbScroller.getBoundingClientRect().right : 280;
    const paneLeft = sbRight - 4;

    const anchors = [pop, statusBar, pill].filter(Boolean);
    const hidden = [];
    const walk = (node) => {
      if (!(node instanceof Element)) return;
      if (anchors.some(a => a === node || a.contains(node))) return;
      if (anchors.some(a => node.contains(a))) {
        for (const child of node.children) walk(child);
        return;
      }
      const disp = getComputedStyle(node).display;
      if (disp === 'contents') {
        for (const child of node.children) walk(child);
        return;
      }
      const r = node.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      if (r.right <= paneLeft) return;
      if (r.left < paneLeft && node.children.length > 0) {
        for (const child of node.children) walk(child);
        return;
      }
      hidden.push({ el: node, prev: node.style.visibility });
      node.style.setProperty('visibility', 'hidden', 'important');
    };
    for (const child of document.body.children) walk(child);
    window.__dshHiddenNodes = hidden;
    const sbR = statusBar.getBoundingClientRect();
    return {
      hidden: hidden.length,
      sbRight: Math.round(sbRight),
      statusBarH: Math.round(sbR.height),
      statusBarTop: Math.round(sbR.top),
      pillTop: Math.round(pr.top),
    };
  })()`, tabId)
  console.log('    [composer-pill hide]', JSON.stringify(hideStats))

  const clip = await evalJs(`(() => {
    const btns = [...document.querySelectorAll('button[aria-haspopup="dialog"]')];
    const pill = btns.find(b => /[¥￥$]/.test(b.textContent || '') && /峰|谷|Peak|Off-peak/i.test((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')));
    const pop = document.querySelector('[role="dialog"][aria-label="用量明细"], [role="dialog"][aria-label="Usage details"]');
    if (!pill || !pop) return null;
    let statusBar = pill;
    const pr = pill.getBoundingClientRect();
    let cur = pill;
    while (cur && cur.parentElement && cur.parentElement !== document.body) {
      const prt = cur.parentElement.getBoundingClientRect();
      if (prt.height > 72 || prt.top < pr.top - 24) break;
      statusBar = cur.parentElement;
      cur = cur.parentElement;
    }
    const dr = pop.getBoundingClientRect();
    const kr = statusBar.getBoundingClientRect();
    const sbScroller = document.querySelector('[data-sidebar-scrollport]');
    const sbRight = sbScroller ? sbScroller.getBoundingClientRect().right : 280;

    const left = Math.max(sbRight + 8, Math.min(dr.left, pr.left, kr.left) - 24);
    const right = Math.min(window.innerWidth - 8, Math.max(dr.right, pr.right, kr.right) + 24);
    const top = Math.max(8, dr.top - 16);
    const bottom = Math.min(window.innerHeight - 4, Math.max(pr.bottom, kr.bottom) + 12);
    return { x: left, y: top, width: right - left, height: bottom - top };
  })()`, tabId)
  if (!clip) throw new Error('Could not measure composer-pill frame')

  const file = lang === 'zh' ? 'composer-pill_zh.png' : 'composer-pill.png'
  try {
    await captureClipPng(clip, path.join(OUT_DIR, file), tabId, { requireAfterSidebar: true })
  } finally {
    await evalJs(`(() => {
      for (const item of (window.__dshHiddenNodes || [])) {
        if (item.prev) item.el.style.visibility = item.prev;
        else item.el.style.removeProperty('visibility');
      }
      window.__dshHiddenNodes = [];
    })()`, tabId)
  }

  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`, tabId)
  await sleep(150)
}

async function waitForKimiExtension(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let st = null
  while (Date.now() < deadline) {
    st = await kimiStatus()
    if (st?.extension_connected) return st
    await sleep(500)
  }
  return st
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const st = await waitForKimiExtension(20000)
  if (!st?.extension_connected) {
    throw new Error('Kimi WebBridge extension is not connected. Please open Chrome/Edge with Kimi extension enabled.')
  }

  let targetUrl = opts.url
  if (!targetUrl) {
    const list = await kimiCmd('list_browser_tabs')
    const found = (list?.tabs || []).find(t => /127\.0\.0\.1:3080|localhost:3080/.test(t.url || ''))
    targetUrl = found ? new URL(found.url).origin + '/' : 'http://127.0.0.1:3080/'
  }

  console.log(`Connecting to ${targetUrl} via Kimi WebBridge (mode: ${opts.demo ? 'demo' : 'real'}; shots: ${opts.only.join(', ')}; langs: ${opts.langs.join(', ')})`)
  const nav = await kimiCmd('navigate', {
    url: targetUrl,
    newTab: true,
    group_title: 'README 截图自动采集',
  })
  const tabId = nav.tabId
  const workId = nav.workId
  let originalLocale = null

  try {
    await waitForCondition(`document.querySelectorAll('button').length > 5`, 10000, tabId)
    await sleep(800)

    const sanitizerSrc = buildFetchSanitizerSource({ demo: opts.demo })
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: sanitizerSrc }, tabId)
    await evalJs(sanitizerSrc, tabId)

    originalLocale = await detectCurrentLocale(tabId)
    console.log(`Detected original UI locale: ${originalLocale}`)

    let hostShell = null
    if (opts.demo) {
      if (opts.only.some(s => ['usage-tab', 'peak-pricing', 'composer-pill'].includes(s))) {
        hostShell = await pickDemoHostSession(tabId, opts.sessionId)
        console.log(`Selected demo host session shell: ${JSON.stringify(hostShell)}`)
      }
    } else {
      if (opts.only.includes('usage-tab')) {
        hostShell = await pickGoldenSession(tabId, opts.sessionId)
        console.log(`Selected real golden session: ${JSON.stringify(hostShell)}`)
      }
      if (opts.only.includes('peak-pricing')) {
        hostShell = await pickPeakSession(tabId)
        console.log(`Selected real peak session: ${JSON.stringify(hostShell)}`)
      }
    }

    const t0 = Date.now()
    for (const lang of opts.langs) {
      console.log(`\n--- Capturing [${lang}] ---`)
      await switchLocale(lang, tabId)
      if (opts.only.includes('token-usage')) {
        console.log('  -> token-usage')
        await captureTokenUsage(lang, opts, tabId)
      }
      if (opts.only.includes('annual-report')) {
        console.log('  -> annual-report')
        await captureAnnualReport(lang, opts, tabId)
      }
      if (opts.only.includes('bill-share')) {
        console.log('  -> bill-share')
        await captureBillShare(lang, opts, tabId)
      }
      if (opts.only.includes('settings-usage')) {
        console.log('  -> settings-usage')
        await captureSettingsUsage(lang, opts, tabId)
      }
      if (opts.only.includes('usage-tab')) {
        console.log('  -> usage-tab')
        await captureUsageTab(lang, hostShell, opts, tabId)
      }
      if (opts.only.includes('pricing-table')) {
        console.log('  -> pricing-table')
        await capturePricingTable(lang, opts, tabId)
      }
      if (opts.only.includes('peak-pricing')) {
        console.log('  -> peak-pricing')
        await capturePeakPricing(lang, hostShell, opts, tabId)
      }
      if (opts.only.includes('composer-pill')) {
        console.log('  -> composer-pill')
        await captureComposerPill(lang, hostShell, opts, tabId)
      }
    }

    console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s.`)
  } finally {
    try { await setDemoClock(null, tabId) } catch {}
    try { await setSidebarCollapsed(false, tabId) } catch {}
    try { await setKimiOverlayHidden(false, tabId) } catch {}
    try { await cdp('Emulation.clearDeviceMetricsOverride', {}, tabId) } catch {}
    try {
      if (originalLocale) {
        await switchLocale(originalLocale, tabId)
      }
    } catch (e) {
      console.warn('Warning: failed to restore original locale:', e.message)
    }
    try {
      if (workId) await kimiCmd('finish_browser_work', { workId })
      else await kimiCmd('close_session', { mode: 'explicit' })
    } catch (e) {
      console.warn('Warning: failed to clean up browser work:', e.message)
    }
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
