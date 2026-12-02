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

const ALL_SHOTS = ['token-usage', 'settings-usage', 'usage-tab']

function parseArgs(argv) {
  const opts = {
    url: '',
    only: [...ALL_SHOTS],
    langs: ['zh', 'en'],
    sessionId: '',
    width: 1660,
    dpr: 1.5,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i]
    else if (a === '--only' && argv[i + 1]) {
      opts.only = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    } else if (a === '--lang' && argv[i + 1]) {
      const v = argv[++i].trim().toLowerCase()
      opts.langs = v === 'both' ? ['zh', 'en'] : v.split(',').map(s => s.trim()).filter(Boolean)
    } else if (a === '--session-id' && argv[i + 1]) opts.sessionId = argv[++i]
    else if (a === '--width' && argv[i + 1]) opts.width = Number(argv[++i]) || 1660
    else if (a === '--dpr' && argv[i + 1]) opts.dpr = Number(argv[++i]) || 1.5
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/capture-readme-shots.mjs [--url <dsh-web-url>] [--only token-usage,settings-usage,usage-tab] [--lang zh|en|both] [--session-id <id>] [--width 1660] [--dpr 1.5]')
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
      signal: AbortSignal.timeout(20000),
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
 * Build the idempotent in-page fetch sanitizer script.
 * Keeps real usage metrics/charts intact while masking every sensitive path,
 * private project name, session title, and stale tool path at the JSON layer.
 */
function buildFetchSanitizerSource() {
  return `(() => {
    const PUBLIC = new Set(${JSON.stringify(PUBLIC_PROJECTS)});
    const MASK = '••••••';
    const DIR_MASK = '~/.dsh/token-usage';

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
        const res = await orig(input, init);
        if (!window.__dshReadmeShotSanitizeEnabled || !url.includes('/token-usage/stats')) {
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
 * Capture a clip region via CDP Page.captureScreenshot with the Kimi glow
 * border hidden and write the resulting PNG directly to `outPath`.
 */
async function captureClipPng(clip, outPath, tabId) {
  await setKimiOverlayHidden(true, tabId)
  await sleep(120)
  try {
    const res = await cdp('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip: {
        x: Math.max(0, Math.floor(clip.x)),
        y: Math.max(0, Math.floor(clip.y)),
        width: Math.ceil(clip.width),
        height: Math.ceil(clip.height),
        scale: 1,
      },
    }, tabId)
    const b64 = res?.data || res?.result?.data
    if (!b64) throw new Error(`CDP captureScreenshot returned no image data: ${JSON.stringify(Object.keys(res || {}))}`)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'))
    const kb = Math.round(fs.statSync(outPath).size / 1024)
    console.log(`  [saved] ${path.relative(REPO_ROOT, outPath)} (${Math.ceil(clip.width)}x${Math.ceil(clip.height)}, ${kb} KB)`)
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

/**
 * Shot 1: Dedicated sidebar "Usage Analytics / 用量分析" full dashboard.
 */
async function captureTokenUsage(lang, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 980, opts.dpr, tabId)

  await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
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
  await sleep(600)

  // Measure the right-hand main column (excluding left sidebar) and its full scroll height
  const layout = await evalJs(`(() => {
    const h = [...document.querySelectorAll('h1,h2,button,[role="tab"]')].find(el => {
      const t = (el.textContent || '').trim();
      return (t === 'Token 用量' || t === 'Token Usage') && el.getBoundingClientRect().left > 180;
    });
    if (!h) return null;
    // Walk up to find the scrollable main pane container
    let scroller = h.parentElement;
    while (scroller && scroller !== document.body) {
      const s = getComputedStyle(scroller);
      if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 20) {
        break;
      }
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.body) {
      // Fallback: find the right-side main area wrapper
      scroller = h.closest('main') || h.parentElement.parentElement;
    }
    scroller.scrollTop = 0;
    const rect = scroller.getBoundingClientRect();
    const fullH = Math.max(scroller.scrollHeight, Math.ceil(rect.height));
    return { x: rect.left, y: rect.top, width: rect.width, fullH };
  })()`, tabId)

  if (!layout) throw new Error('Could not locate Usage Analytics main column')

  // Resize emulated viewport height to full content height so the entire dashboard
  // renders naturally in a single clean frame without clipped scrollbars.
  const targetHeight = Math.min(Math.max(layout.fullH + 40, 1000), 2600)
  await setViewport(opts.width, targetHeight, opts.dpr, tabId)
  await sleep(300)

  const clip = await evalJs(`(() => {
    const h = [...document.querySelectorAll('h1,h2,button,[role="tab"]')].find(el => {
      const t = (el.textContent || '').trim();
      return (t === 'Token 用量' || t === 'Token Usage') && el.getBoundingClientRect().left > 180;
    });
    let scroller = h?.parentElement;
    while (scroller && scroller !== document.body) {
      const s = getComputedStyle(scroller);
      const r = scroller.getBoundingClientRect();
      if (r.left > 180 && r.width > 700 && (s.overflowY === 'auto' || s.overflowY === 'scroll' || scroller.tagName === 'MAIN')) {
        break;
      }
      scroller = scroller.parentElement;
    }
    const r = (scroller || h.parentElement).getBoundingClientRect();
    // Compute real bottom from last visible descendant inside scroller
    let maxBottom = r.top + 400;
    for (const child of (scroller || h.parentElement).children) {
      const cr = child.getBoundingClientRect();
      if (cr.height > 0 && cr.bottom > maxBottom) maxBottom = cr.bottom;
    }
    const padBottom = 24;
    return {
      x: r.left,
      y: r.top,
      width: r.width,
      height: Math.min(maxBottom - r.top + padBottom, r.height),
    };
  })()`, tabId)

  const file = lang === 'zh' ? 'token-usage_zh.png' : 'token-usage.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId)
}

/**
 * Shot 2: Settings -> Token Usage modal (7d + By model tab).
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
  await sleep(450)

  // Switch bottom detail tab to "按模型" / "By model"
  await clickByText(['按模型', 'By model'], '[role="dialog"]', tabId)
  await sleep(400)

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
 * aux toggle, model mix band, and anchored Auto-compact line formula popover.
 */
async function captureUsageTab(lang, golden, opts, tabId) {
  await closeSettingsDialog(tabId)
  await setViewport(opts.width, 980, opts.dpr, tabId)

  // Open Usage Analytics board first, then Ctrl+Click the golden session row in the Sessions card
  await clickByText(['用量分析', 'Usage Analytics'], null, tabId)
  await waitForCondition(
    `(document.body.innerText || '').includes('~/.dsh/token-usage')`,
    8000,
    tabId,
  )

  // Make sure 30d is active so golden session is in the Sessions list
  await evalJs(`(async () => {
    const rangeBtn = [...document.querySelectorAll('button')].find(b => /^(1d|7d|30d|自定义|Custom)$/.test((b.textContent || '').trim()));
    if (rangeBtn && (rangeBtn.textContent || '').trim() !== '30d') {
      rangeBtn.click();
      await new Promise(r => setTimeout(r, 180));
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], button')].find(e => (e.textContent || '').trim() === '30d');
      if (opt) opt.click();
    }
  })()`, tabId)
  await sleep(500)

  // Dispatch Control keydown so UsageRows binds its jumpable onClick handler,
  // then click the exact `[data-session-row="<sessionId>"] button` directly.
  const opened = await evalJs(`(async () => {
    const sid = ${JSON.stringify(golden.sessionId)};
    const row = document.querySelector('[data-session-row="' + CSS.escape(sid) + '"]')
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
    throw new Error(`Failed to open golden session from dashboard: ${JSON.stringify(opened)}`)
  }

  // Wait for conversation view tabs ("对话 / 轨迹 / 用量" or "Chat / Trajectory / Usage") and switch to Usage
  await waitForCondition(
    `[...document.querySelectorAll('button, [role="tab"]')].some(e => /^(用量|Usage)$/.test((e.textContent || '').trim()) && e.getBoundingClientRect().left > 180)`,
    6000,
    tabId,
  )
  await clickByText(['用量', 'Usage'], null, tabId)

  // Wait for UsageView content (trend + request pool)
  await waitForCondition(
    `document.querySelector('[data-conversation-composer-overlay]') && ((document.body.innerText || '').includes('最新请求') || (document.body.innerText || '').includes('Latest request'))`,
    8000,
    tabId,
  )
  await sleep(450)

  // Switch trend axis to Request order ("请求序" / "Order") so new bar trend shines
  await clickByText(['请求序', 'Order'], '[data-conversation-composer-overlay]', tabId)
  await sleep(300)

  // Mask host-rendered conversation header title + any subagent title cells in UsageView
  await evalJs(`(() => {
    const MASK = '••••••';
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    // 1. Mask top header session title (located at y < 48, x > 180)
    const headerCandidates = [...document.querySelectorAll('header *, [class*="header"] *, [class*="topBar"] *, [class*="title"]')]
      .filter(el => {
        if (el.children.length > 0) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height === 0 || r.top > 52 || r.left < 180) return false;
        const t = (el.textContent || '').trim();
        if (!t || /^(标准模式|Standard|对话|轨迹|用量|Chat|Trajectory|Usage|Agent|Plan|Fast)$/i.test(t)) return false;
        return true;
      });
    if (headerCandidates[0]) {
      headerCandidates[0].textContent = MASK;
    }

    // 2. Mask any host-mirrored subagent row titles in the subagents table if present
    if (overlay) {
      for (const td of overlay.querySelectorAll('tbody tr td:first-child')) {
        const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          const s = (node.nodeValue || '').trim();
          if (s && !/^(本会话|子会话|团队模式|一次性|可持续|This session|Subagent|Team|One-shot|Continuable|无子会话|No subagents)$/.test(s) && !/^含 \d+/.test(s)) {
            node.nodeValue = MASK;
            break;
          }
        }
      }
    }
  })()`, tabId)

  // Expand viewport height so the entire UsageView (trend + pool + context health card) fits cleanly
  const fullHeight = await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return 1400;
    overlay.scrollTop = 0;
    const rect = overlay.getBoundingClientRect();
    return Math.ceil(rect.top + overlay.scrollHeight + 28);
  })()`, tabId)

  await setViewport(opts.width, Math.min(Math.max(fullHeight, 1100), 2400), opts.dpr, tabId)
  await sleep(300)

  // Click "自动压缩线" / "Auto-compact line" to pin the Body Portal formula popover (if present)
  await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return false;
    const btn = [...overlay.querySelectorAll('button')].find(b => /自动压缩线|Auto-compact line/i.test(b.textContent || ''));
    if (btn) {
      btn.click();
      return true;
    }
    return false;
  })()`, tabId)
  await sleep(300)

  // Measure the right-hand conversation column (from top bar down to bottom of UsageView)
  const clip = await evalJs(`(() => {
    const overlay = document.querySelector('[data-conversation-composer-overlay]');
    if (!overlay) return null;
    const r = overlay.getBoundingClientRect();
    // Include the conversation header + view tabs sitting right above overlay (starting at y = 0)
    let maxBottom = r.top + 500;
    for (const child of overlay.children) {
      const cr = child.getBoundingClientRect();
      if (cr.height > 0 && cr.bottom > maxBottom) maxBottom = cr.bottom;
    }
    return {
      x: r.left,
      y: 0,
      width: r.width,
      height: Math.min(maxBottom + 24, window.innerHeight),
    };
  })()`, tabId)

  if (!clip) throw new Error('Could not measure UsageView column')

  const file = lang === 'zh' ? 'usage-tab_zh.png' : 'usage-tab.png'
  await captureClipPng(clip, path.join(OUT_DIR, file), tabId)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const st = await kimiStatus()
  if (!st?.extension_connected) {
    throw new Error('Kimi WebBridge extension is not connected. Please open Chrome/Edge with Kimi extension enabled.')
  }

  // Locate target dsh web URL
  let targetUrl = opts.url
  if (!targetUrl) {
    const list = await kimiCmd('list_browser_tabs')
    const found = (list?.tabs || []).find(t => /127\.0\.0\.1:3080|localhost:3080/.test(t.url || ''))
    targetUrl = found ? new URL(found.url).origin + '/' : 'http://127.0.0.1:3080/'
  }

  console.log(`Connecting to ${targetUrl} via Kimi WebBridge (shots: ${opts.only.join(', ')}; langs: ${opts.langs.join(', ')})`)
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

    // Inject network-layer sanitizer (both for future reloads and current document)
    const sanitizerSrc = buildFetchSanitizerSource()
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: sanitizerSrc }, tabId)
    await evalJs(sanitizerSrc, tabId)

    originalLocale = await detectCurrentLocale(tabId)
    console.log(`Detected original UI locale: ${originalLocale}`)

    let golden = null
    if (opts.only.includes('usage-tab')) {
      golden = await pickGoldenSession(tabId, opts.sessionId)
      console.log(`Selected golden session: ${JSON.stringify(golden)}`)
    }

    const t0 = Date.now()
    for (const lang of opts.langs) {
      console.log(`\n--- Capturing [${lang}] ---`)
      await switchLocale(lang, tabId)
      if (opts.only.includes('token-usage')) {
        console.log('  -> token-usage')
        await captureTokenUsage(lang, opts, tabId)
      }
      if (opts.only.includes('settings-usage')) {
        console.log('  -> settings-usage')
        await captureSettingsUsage(lang, opts, tabId)
      }
      if (opts.only.includes('usage-tab')) {
        console.log('  -> usage-tab')
        await captureUsageTab(lang, golden, opts, tabId)
      }
    }

    console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s.`)
  } finally {
    // Always restore viewport, overlay visibility, original locale, and close temporary tab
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
