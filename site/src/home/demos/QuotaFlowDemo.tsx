import { useEffect, useState } from 'react'
import { useInView } from '../../components/common'
import { usePick } from '../../i18n'
import { DemoStage, type StageStep } from './DemoStage'
import { useStepper } from './useStepper'

const STEPS: StageStep[] = [
  { label: { zh: '没装插件', en: 'Without' }, tone: 'bad' },
  { label: { zh: '侧栏+右栏停靠', en: 'Sidebar & Dock' }, tone: 'good' },
  { label: { zh: '52周热力+环比', en: 'Heatmap & Δ%' }, tone: 'amber' },
]
const DURATIONS = [5400, 5400, 5600]

const CONSOLES = [
  { name: 'DSH', sub: { zh: '写代码中', en: 'Coding' }, color: '#38bdf8' },
  { name: '智谱后台', sub: { zh: '查 5h 窗口', en: '5h Window' }, color: '#34d399' },
  { name: 'DeepSeek', sub: { zh: '查余额峰谷', en: 'Balance' }, color: '#fbbf24' },
  { name: 'OpenCode', sub: { zh: '查周额度', en: 'Weekly Cap' }, color: '#fb7185' },
]

const HOPS = [
  { zh: '想知道今日花了多少 → 跳出对话切去大屏', en: 'Check today’s spend → leave chat' },
  { zh: 'GLM 5h 窗口快满了吗 → 开浏览器登智谱控制台', en: 'GLM 5h cap? → open Zhipu console' },
  { zh: '这周比上周更省吗 → 翻 7 天柱图自己心算日均', en: 'This week vs last? → mental math' },
]

// 14 weeks x 7 days compact heatmap matrix (0..4 intensity)
const HEATMAP_CELLS = [
  1, 2, 0, 3, 2, 1, 0, 2, 3, 4, 2, 1, 0, 1,
  0, 1, 3, 4, 3, 2, 1, 3, 4, 2, 3, 1, 2, 0,
  2, 3, 2, 1, 4, 3, 2, 1, 2, 3, 4, 3, 2, 1,
  1, 0, 2, 3, 2, 4, 3, 2, 1, 4, 3, 2, 1, 2,
  3, 2, 1, 2, 3, 1, 0, 3, 4, 3, 2, 4, 3, 1,
  0, 1, 2, 1, 0, 2, 3, 2, 1, 2, 3, 1, 2, 3,
  1, 2, 0, 1, 2, 1, 1, 0, 2, 1, 3, 2, 1, 4,
]

export function QuotaFlowDemo() {
  const pick = usePick()
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.3 })
  const { step, auto, cycle, goTo, replay, duration } = useStepper(DURATIONS, inView)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    setTick(0)
    const id = window.setInterval(() => setTick((t) => t + 1), step === 0 ? 620 : 1200)
    return () => window.clearInterval(id)
  }, [step, cycle])

  const hopIdx = tick % CONSOLES.length
  const hopCount = tick + 1
  const sidebarHover = step === 1 && tick >= 1
  const amberTier = step === 2 && tick >= 2

  const heatColor = (lvl: number) => {
    if (lvl === 0) return 'rgba(255,255,255,0.05)'
    if (amberTier) {
      return ['#78350f', '#b45309', '#f59e0b', '#fbbf24'][lvl - 1]
    }
    return ['#064e3b', '#047857', '#10b981', '#34d399'][lvl - 1]
  }

  return (
    <div ref={ref}>
      <DemoStage
        title={pick({ zh: 'DSH Web · 侧栏摘要 / 右栏停靠 / 热力图', en: 'DSH Web · Sidebar / Dock / Heatmap' })}
        steps={STEPS}
        step={step}
        auto={auto}
        cycle={cycle}
        duration={duration}
        onStep={goTo}
        onReplay={replay}
      >
        {step === 0 ? (
          <div key={`bad-${cycle}`} style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8 }}>
              {CONSOLES.map((c, i) => {
                const on = i === hopIdx
                return (
                  <div
                    key={c.name}
                    style={{
                      padding: '12px 8px',
                      borderRadius: 12,
                      textAlign: 'center',
                      border: `1.5px solid ${on ? c.color : 'rgba(255,255,255,0.09)'}`,
                      background: on ? `${c.color}16` : 'rgba(255,255,255,0.02)',
                      transform: on ? 'translateY(-3px)' : 'none',
                      transition: 'all 0.25s',
                    }}
                  >
                    <div className="mono" style={{ fontWeight: 700, fontSize: 12.5, color: on ? c.color : 'var(--text-2)' }}>
                      {c.name}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>{pick(c.sub)}</div>
                  </div>
                )
              })}
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              {HOPS.map((h, i) => (
                <div
                  key={h.en}
                  className="d-line"
                  style={{
                    animationDelay: `${250 + i * 620}ms`,
                    fontSize: 12.5,
                    padding: '8px 12px',
                    borderRadius: 9,
                    background: 'rgba(245, 158, 11, 0.05)',
                    border: '1px solid rgba(245, 158, 11, 0.18)',
                    color: 'var(--text-2)',
                  }}
                >
                  <span style={{ color: 'var(--amber)', marginRight: 8 }}>⇄</span>
                  {pick(h)}
                </div>
              ))}
            </div>

            <div style={{ marginTop: 'auto', display: 'flex', alignItems: 'baseline', gap: 10 }}>
              <span className="mono" style={{ fontSize: 34, fontWeight: 900, color: 'var(--amber-bright)' }}>
                ×{hopCount}
              </span>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                {pick({ zh: '次切屏查账与查额度 · 编码心流频频打断', en: 'tab switches · coding flow broken' })}
              </span>
            </div>
          </div>
        ) : step === 1 ? (
          <div key={`dock-${cycle}`} style={{ display: 'grid', gridTemplateColumns: '146px minmax(0, 1fr) 156px', gap: 10, height: '100%' }}>
            {/* Left Sidebar with resident mini summary */}
            <div className="d-box" style={{ padding: 10, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div style={{ display: 'grid', gap: 6 }}>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>DSH SIDEBAR</div>
                <div style={{ fontSize: 11.5, padding: '5px 7px', borderRadius: 7, background: 'rgba(255,255,255,0.06)' }}>
                  # refactor-billing
                </div>
                <div style={{ fontSize: 11.5, padding: '5px 7px', color: 'var(--dim)' }}>
                  # cache-survival
                </div>
              </div>

              <div
                style={{
                  padding: '9px 8px',
                  borderRadius: 10,
                  background: sidebarHover ? 'rgba(52, 211, 153, 0.12)' : 'rgba(255,255,255,0.04)',
                  border: `1px solid ${sidebarHover ? 'rgba(52, 211, 153, 0.45)' : 'var(--line)'}`,
                  transition: 'all 0.3s',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}>
                  <span style={{ fontWeight: 700 }}>{pick({ zh: '今日用量', en: 'Today' })}</span>
                  <span className="mono" style={{ color: 'var(--emerald)', fontWeight: 800 }}>¥8.42</span>
                </div>
                <div style={{ height: 4, borderRadius: 99, background: 'rgba(255,255,255,0.08)', margin: '6px 0 4px', overflow: 'hidden' }}>
                  <div style={{ width: '42%', height: '100%', background: 'var(--emerald)' }} />
                </div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>
                  {pick({ zh: '谷时 · 日预算 42%', en: 'Off-Peak · 42%' })}
                </div>
              </div>
            </div>

            {/* Center active chat */}
            <div className="d-box" style={{ padding: 11, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>CHAT · {pick({ zh: '零打断编码', en: 'Stay in flow' })}</div>
              <div className="d-bubble d-bubble--user" style={{ maxWidth: '94%', fontSize: 11.5 }}>
                {pick({ zh: '把配额卡片加上行内排费开关', en: 'Add inline cost-exclude toggle' })}
              </div>
              <div className="d-bubble" style={{ maxWidth: '94%', fontSize: 11.5 }}>
                {pick({ zh: '已更新 GlobalQuotaPanel.tsx 并跑通单测 ✓', en: 'Updated GlobalQuotaPanel.tsx ✓' })}
              </div>
              {sidebarHover && (
                <div className="d-line" style={{ marginTop: 'auto', padding: '8px 9px', borderRadius: 9, background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)', fontSize: 11 }}>
                  <b style={{ color: 'var(--amber-bright)' }}>{pick({ zh: '悬停侧栏摘要展开：', en: 'Sidebar hover:' })}</b>{' '}
                  {pick({ zh: '命中率 84% · 点击一键直达大屏', en: '84% hit · 1-click dashboard' })}
                </div>
              )}
            </div>

            {/* Right-rail docked Session Usage */}
            <div className="d-box" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8, borderColor: 'rgba(245, 158, 11, 0.32)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 10.5, color: 'var(--amber-bright)', fontWeight: 700 }}>
                  {pick({ zh: '右栏停靠', en: 'DOCKED' })}
                </span>
                <span className="live-dot" style={{ marginRight: 0 }} />
              </div>
              <div style={{ padding: '7px 8px', borderRadius: 8, background: 'rgba(255,255,255,0.03)' }}>
                <div style={{ fontSize: 10, color: 'var(--dim)' }}>{pick({ zh: '会话实时花费', en: 'Session spend' })}</div>
                <div className="mono" style={{ fontSize: 16, fontWeight: 800, color: 'var(--text)' }}>¥1.26</div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--emerald)' }}>68.4 tok/s</div>
              </div>
              <div style={{ display: 'grid', gap: 5, fontSize: 10.5 }} className="mono">
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--muted)' }}>GLM 5h</span>
                  <span style={{ color: 'var(--emerald)' }}>74%</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--muted)' }}>OpenCode</span>
                  <span style={{ color: 'var(--sky)' }}>82%</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--muted)' }}>DeepSeek</span>
                  <span style={{ color: 'var(--amber-bright)' }}>¥128</span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div key={`heat-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
              <div className="d-box" style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 11, color: 'var(--dim)' }}>{pick({ zh: '本周总 Token', en: 'This Week Tokens' })}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4 }}>
                  <span className="mono" style={{ fontSize: 17, fontWeight: 800 }}>48.6M</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--emerald)', fontWeight: 700 }}>+18%</span>
                </div>
              </div>
              <div className="d-box" style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 11, color: 'var(--dim)' }}>{pick({ zh: '本周实付', en: 'This Week Spend' })}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4 }}>
                  <span className="mono" style={{ fontSize: 17, fontWeight: 800, color: 'var(--amber-bright)' }}>¥64.2</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--emerald)', fontWeight: 700 }}>-12%</span>
                </div>
              </div>
              <div className="d-box" style={{ padding: '10px 12px' }}>
                <div style={{ fontSize: 11, color: 'var(--dim)' }}>{pick({ zh: '日均对比上周', en: 'Daily Avg vs Last' })}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4 }}>
                  <span className="mono" style={{ fontSize: 17, fontWeight: 800 }}>¥10.7/d</span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>vs ¥12.1</span>
                </div>
              </div>
            </div>

            <div className="d-box" style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <span style={{ fontSize: 12, fontWeight: 700 }}>
                  {pick({ zh: '12–52 周多周活跃热力图', en: '12–52 Week Activity Heatmap' })}
                </span>
                <span className={`d-badge ${amberTier ? 'd-badge--amber' : 'd-badge--emerald'}`}>
                  {amberTier ? pick({ zh: '费用琥珀阶', en: 'Amber Cost Tier' }) : pick({ zh: 'Token 绿阶', en: 'Emerald Token Tier' })}
                </span>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(14, minmax(0, 1fr))',
                  gap: 4,
                }}
              >
                {HEATMAP_CELLS.map((lvl, idx) => (
                  <div
                    key={idx}
                    style={{
                      aspectRatio: '1 / 1',
                      borderRadius: 4,
                      background: heatColor(lvl),
                      transition: 'background 0.45s ease',
                    }}
                  />
                ))}
              </div>

              <div style={{ marginTop: 10, fontSize: 11.5, color: 'var(--muted)', display: 'flex', justifyContent: 'space-between' }}>
                <span>{pick({ zh: '点击任意活跃格直钻当日 24h 分时柱图', en: 'Click any cell for 24h drill-down' })}</span>
                <span className="mono" style={{ color: 'var(--emerald)' }}>← {pick({ zh: '返回恢复热力图', en: 'Back restores' })}</span>
              </div>
            </div>
          </div>
        )}
      </DemoStage>
    </div>
  )
}
