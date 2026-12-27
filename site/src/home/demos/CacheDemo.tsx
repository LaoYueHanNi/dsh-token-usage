import { useEffect, useState } from 'react'
import { useInView } from '../../components/common'
import { usePick } from '../../i18n'
import { DemoStage, type StageStep } from './DemoStage'
import { useStepper } from './useStepper'

const STEPS: StageStep[] = [
  { label: { zh: '没装插件', en: 'Without' }, tone: 'bad' },
  { label: { zh: '45天生存拟合', en: 'PAVA Fit' }, tone: 'amber' },
  { label: { zh: '发前亮无缓存', en: 'Cold Alert' }, tone: 'good' },
]
const DURATIONS = [5400, 5600, 5600]

const DOTS = [
  { min: 1.5, hit: true, y: 54 },
  { min: 3.1, hit: true, y: 66 },
  { min: 4.8, hit: true, y: 50 },
  { min: 6.2, hit: true, y: 62 },
  { min: 7.9, hit: true, y: 56 },
  { min: 11.6, hit: false, y: 146 },
  { min: 14.5, hit: false, y: 158 },
  { min: 18.2, hit: false, y: 150 },
  { min: 24.0, hit: false, y: 156 },
]

export function CacheDemo() {
  const pick = usePick()
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.3 })
  const { step, auto, cycle, goTo, replay, duration } = useStepper(DURATIONS, inView)
  const [phase, setPhase] = useState(0)

  useEffect(() => {
    setPhase(0)
    const marks =
      step === 0
        ? [800, 1900, 2900]
        : step === 1
          ? [300, 1200, 2300]
          : [700, 1600, 2600]
    const timers = marks.map((ms, idx) => window.setTimeout(() => setPhase(idx + 1), ms))
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [step, cycle])

  const plotLeft = 40
  const plotW = 420
  const xFor = (m: number) => plotLeft + (m / 28) * plotW
  const thresholdX = xFor(11)

  const idleMin = phase === 0 ? 4 : phase === 1 ? 9 : phase === 2 ? 12 : 16
  const isCold = step === 2 && idleMin >= 11

  return (
    <div ref={ref}>
      <DemoStage
        title={pick({ zh: 'deepseek-official / deepseek-v4.1-flash', en: 'deepseek-official / deepseek-v4.1-flash' })}
        steps={STEPS}
        step={step}
        auto={auto}
        cycle={cycle}
        duration={duration}
        onStep={goTo}
        onReplay={replay}
      >
        {step === 0 ? (
          <div key={`bad-${cycle}`} className="d-chat-shell">
            <div className="d-chat-body">
              <div className="d-bubble" style={{ alignSelf: 'center', fontSize: 11.5, color: 'var(--dim)', background: 'transparent', border: '1px dashed var(--line)' }}>
                {pick({ zh: '☕ 离开 15 分钟倒了杯水，回来继续刚才 118k 长对话…', en: '☕ Stepped away 15m, returning to a 118k-token chat…' })}
              </div>

              {phase >= 1 && (
                <div className="d-bubble d-bubble--user d-line">
                  {pick({ zh: '顺便把刚才那个边界条件也补个单测', en: 'Also add a unit test for that edge case' })}
                </div>
              )}

              {phase >= 2 && (
                <div className="d-box d-box--bad d-line" style={{ marginTop: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span className="mono" style={{ fontSize: 12, fontWeight: 800, color: 'var(--rose)' }}>
                      ⚠ CACHE MISS · 8.2%
                    </span>
                    <span className="d-badge d-badge--rose">×6.2 {pick({ zh: '成本飙升', en: 'cost spike' })}</span>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.55 }}>
                    {pick({
                      zh: '前缀缓存已在静默第 11 分钟过期，本轮 118,400 输入 Token 全部按未命中原价重算：单句扣费 ¥1.86（命中时仅需 ¥0.30）。',
                      en: 'Prefix cache expired at minute 11 — all 118.4k input tokens recomputed at full price: ¥1.86 instead of ¥0.30.',
                    })}
                  </div>
                </div>
              )}

              {phase >= 3 && (
                <div className="d-line" style={{ fontSize: 12, color: 'var(--rose)', marginTop: 'auto', textAlign: 'center' }}>
                  {pick({ zh: '✕ 发之前毫无提示，扣完费才知道缓存早已失效', en: '✕ Zero warning before sending — only discovered after paying' })}
                </div>
              )}
            </div>

            <div className="d-composer">
              <span style={{ fontSize: 12, color: 'var(--faint)' }}>{pick({ zh: '输入消息…（无缓存状态提示）', en: 'Message… (no cache warning)' })}</span>
              <span className="d-badge d-badge--muted">118.4k tok</span>
            </div>
          </div>
        ) : step === 1 ? (
          <div key={`fit-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
              <span style={{ color: 'var(--muted)' }}>
                {pick({ zh: '近 45 天真实停顿样本 · 14 天半衰期 Weighted PAVA', en: '45d local samples · 14d half-life Weighted PAVA' })}
              </span>
              <div style={{ display: 'flex', gap: 10 }}>
                <span style={{ color: 'var(--emerald)' }}>● {pick({ zh: '命中', en: 'Hit' })}</span>
                <span style={{ color: 'var(--rose)' }}>● {pick({ zh: '丢失', en: 'Expired' })}</span>
              </div>
            </div>

            <div className="d-box" style={{ padding: '12px 10px 8px' }}>
              <svg viewBox="0 0 490 205" style={{ width: '100%', height: 'auto', display: 'block' }}>
                <defs>
                  <linearGradient id="cd-alive" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stopColor="#10b981" stopOpacity="0.16" />
                    <stop offset="100%" stopColor="#10b981" stopOpacity="0.03" />
                  </linearGradient>
                  <linearGradient id="cd-miss" x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stopColor="#fb7185" stopOpacity="0.2" />
                    <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.04" />
                  </linearGradient>
                </defs>

                {phase >= 3 && (
                  <>
                    <rect x={plotLeft} y={24} width={thresholdX - plotLeft} height={148} rx={6} fill="url(#cd-alive)" />
                    <rect x={thresholdX} y={24} width={plotLeft + plotW - thresholdX} height={148} rx={6} fill="url(#cd-miss)" />
                  </>
                )}

                {[46, 102, 158].map((gy, idx) => (
                  <g key={gy}>
                    <line x1={plotLeft} y1={gy} x2={plotLeft + plotW} y2={gy} stroke="rgba(255,255,255,0.08)" strokeDasharray={idx === 1 ? '4 4' : undefined} />
                    <text x={plotLeft - 8} y={gy + 4} textAnchor="end" fill="#71717a" fontSize="10" fontFamily="var(--font-mono)">
                      {idx === 0 ? '100%' : idx === 1 ? '50%' : '0%'}
                    </text>
                  </g>
                ))}

                <line x1={plotLeft} y1={174} x2={plotLeft + plotW} y2={174} stroke="rgba(255,255,255,0.22)" />
                {[0, 4, 8, 11, 16, 22, 28].map((m) => (
                  <text
                    key={m}
                    x={xFor(m)}
                    y={192}
                    textAnchor="middle"
                    fill={m === 11 && phase >= 3 ? '#fbbf24' : '#71717a'}
                    fontWeight={m === 11 ? 700 : 400}
                    fontSize="10.5"
                    fontFamily="var(--font-mono)"
                  >
                    {m}m
                  </text>
                ))}

                {phase >= 2 && (
                  <path
                    d={`M ${xFor(0)} 48 L ${xFor(7.9)} 52 L ${xFor(9.5)} 104 L ${xFor(11)} 150 L ${xFor(28)} 158`}
                    fill="none"
                    stroke="#f59e0b"
                    strokeWidth="2.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray="620"
                    strokeDashoffset="620"
                    style={{ animation: 'draw 1.1s ease forwards' }}
                  />
                )}

                {phase >= 1 &&
                  DOTS.map((d, i) => (
                    <g key={i} className="d-line" style={{ animationDelay: `${i * 95}ms` }}>
                      <circle cx={xFor(d.min)} cy={d.y} r="8" fill={d.hit ? '#10b981' : '#fb7185'} fillOpacity="0.18" />
                      <circle cx={xFor(d.min)} cy={d.y} r="4" fill={d.hit ? '#10b981' : '#fb7185'} stroke="#09090b" strokeWidth="1.4" />
                    </g>
                  ))}

                {phase >= 3 && (
                  <g className="d-line">
                    <line x1={thresholdX} y1={24} x2={thresholdX} y2={174} stroke="#f59e0b" strokeWidth="2" strokeDasharray="5 4" />
                    <rect x={thresholdX - 64} y={6} width="128" height="22" rx="11" fill="#f59e0b" />
                    <text x={thresholdX} y={20.5} textAnchor="middle" fill="#09090b" fontSize="10.5" fontWeight="800" fontFamily="var(--font-mono)">
                      missFrom = 11m
                    </text>
                  </g>
                )}
              </svg>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 'auto' }}>
              <div className="d-box" style={{ padding: '10px 12px' }}>
                <div className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--emerald)' }}>≤ 8m · {pick({ zh: '保持静默', en: 'Stays Silent' })}</div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{pick({ zh: '绝不误导承诺「一定命中」', en: 'Never falsely promises warm' })}</div>
              </div>
              <div className="d-box" style={{ padding: '10px 12px', borderColor: 'rgba(251, 113, 133, 0.35)' }}>
                <div className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--rose)' }}>≥ 11m · {pick({ zh: '单向预警', en: 'One-Way Alert' })}</div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{pick({ zh: '累计 ≥2 次丢失即激活红标', en: 'Activates after ≥2 timeouts' })}</div>
              </div>
            </div>
          </div>
        ) : (
          <div key={`alert-${cycle}`} className="d-chat-shell">
            <div className="d-chat-body">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                  {pick({ zh: '本地静默时钟（零轮询）', en: 'Local idle clock (zero polling)' })}
                </span>
                <span className={`d-badge ${isCold ? 'd-badge--rose' : 'd-badge--emerald'}`}>
                  {pick({ zh: `已静默 ${idleMin}m`, en: `Idle ${idleMin}m` })}
                </span>
              </div>

              <div className="d-bubble">
                {pick({ zh: '上次回复已完成：重构 coupon-engine 并通过 24 条单测。', en: 'Last reply finished: refactored coupon-engine with 24 passing tests.' })}
              </div>

              {isCold && (
                <div className="d-popover">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <strong style={{ color: '#fda4af', fontSize: 12.5 }}>
                      {pick({ zh: '下条消息可能丢失前缀缓存', en: 'Next turn may miss prefix cache' })}
                    </strong>
                    <span className="d-badge d-badge--rose-solid">{pick({ zh: '无缓存', en: 'Cold' })}</span>
                  </div>
                  <div style={{ color: 'var(--text-2)', lineHeight: 1.55 }}>
                    {pick({
                      zh: `当前已静默 ${idleMin}m，已超过该模型族近 45 天拟合阈值 11m（≤8m 命中 · ≥11m 丢失）。可考虑先整理问题再合并发送或切新会话。`,
                      en: `Idle ${idleMin}m exceeds the 11m fitted threshold from 45-day samples. Batch your follow-ups or start a fresh thread.`,
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="d-composer">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <span className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>¥0.94</span>
                {isCold ? (
                  <span className="d-badge d-badge--rose-solid">{pick({ zh: '无缓存', en: 'Cold' })}</span>
                ) : (
                  <span className="d-badge d-badge--emerald">{pick({ zh: '谷时 · 正常', en: 'Off-Peak' })}</span>
                )}
                <span className="d-badge d-badge--muted">{pick({ zh: '日预算 38%', en: 'Daily 38%' })}</span>
              </div>
              <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                {isCold ? pick({ zh: '发前心里已有数 ✓', en: 'Warned before sending ✓' }) : pick({ zh: '等待输入…', en: 'Waiting…' })}
              </span>
            </div>
          </div>
        )}
      </DemoStage>
    </div>
  )
}
