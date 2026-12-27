import { useEffect, useState } from 'react'
import { useInView } from '../../components/common'
import { usePick } from '../../i18n'
import { DemoStage, type StageStep } from './DemoStage'
import { useStepper } from './useStepper'

const STEPS: StageStep[] = [
  { label: { zh: '没装插件', en: 'Without' }, tone: 'bad' },
  { label: { zh: '排费 + 折扣', en: 'True Spend' }, tone: 'amber' },
  { label: { zh: '峰谷错峰', en: 'Peak/Off-Peak' }, tone: 'good' },
]
const DURATIONS = [5400, 5600, 5400]

const PEAK_HOURS = [
  { h: '08', peak: false, val: 28 },
  { h: '09', peak: true, val: 72 },
  { h: '10', peak: true, val: 88 },
  { h: '11', peak: true, val: 64 },
  { h: '12', peak: false, val: 46 },
  { h: '13', peak: false, val: 38 },
  { h: '14', peak: true, val: 82 },
  { h: '15', peak: true, val: 94 },
  { h: '16', peak: true, val: 76 },
  { h: '17', peak: true, val: 62 },
  { h: '18', peak: false, val: 54 },
  { h: '20', peak: false, val: 66 },
]

export function BillingDemo() {
  const pick = usePick()
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.3 })
  const { step, auto, cycle, goTo, replay, duration } = useStepper(DURATIONS, inView)
  const [phase, setPhase] = useState(0)

  useEffect(() => {
    setPhase(0)
    const marks =
      step === 0
        ? [1500]
        : step === 1
          ? [650, 1500, 2400, 3300]
          : [700, 1900, 3100]
    const timers = marks.map((ms, idx) => window.setTimeout(() => setPhase(idx + 1), ms))
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [step, cycle])

  // Step 1 dynamic reductions: 103.00 -> 83.40 (exclude zhipu) -> 73.28 (exclude kimi) -> 52.24 (magpie x0.5)
  const zhipuOff = step === 1 && phase >= 1
  const kimiOff = step === 1 && phase >= 2
  const magpieHalf = step === 1 && phase >= 3
  const step1Total =
    31.2 +
    (magpieHalf ? 21.04 : 42.08) +
    (zhipuOff ? 0 : 19.6) +
    (kimiOff ? 0 : 10.12)

  // Step 2: peak -> off-peak / holiday simulation
  const holidayMode = step === 2 && phase >= 2

  return (
    <div ref={ref}>
      <DemoStage
        title={pick({ zh: 'DSH Web · 用量看板 / 供应商核算', en: 'DSH Web · Billing & Providers' })}
        steps={STEPS}
        step={step}
        auto={auto}
        cycle={cycle}
        duration={duration}
        onStep={goTo}
        onReplay={replay}
      >
        {step === 0 ? (
          <div key={`bad-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
            <div className={`d-box ${phase >= 1 ? 'd-box--bad' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {pick({ zh: '把所有 Token 按目录价混算在一起', en: 'All routes summed at list price' })}
                </span>
                <span className="d-badge d-badge--rose">
                  {pick({ zh: '虚高 +97%', en: 'Inflated +97%' })}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
                <span className="mono" style={{ fontSize: 34, fontWeight: 900, color: phase >= 1 ? 'var(--rose)' : 'var(--text)' }}>
                  ¥103.00
                </span>
                <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                  {pick({ zh: '到底真花了多少？完全看不出', en: 'How much did you actually spend?' })}
                </span>
              </div>
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              {[
                { name: 'deepseek-official', note: { zh: '峰时 ×2 / 谷时 ×1 全混在一起', en: 'Peak ×2 & off-peak mixed blindly' }, price: '¥31.20', delay: 200 },
                { name: 'magpie-relay (5折中转)', note: { zh: '仍按官方 1× 原价虚算', en: 'Counted at 1× catalog price' }, price: '¥42.08', delay: 550 },
                { name: 'zai-coding-cn (包月)', note: { zh: '明明已包月，却计入按量总账', en: 'Flat-rate counted as metered spend' }, price: '¥19.60', delay: 900 },
                { name: 'kimi-for-coding (包月)', note: { zh: '包月重复计费把预算条顶爆', en: 'Triggers false budget alarms' }, price: '¥10.12', delay: 1250 },
              ].map((r) => (
                <div key={r.name} className="d-row d-line" style={{ animationDelay: `${r.delay}ms` }}>
                  <div>
                    <div className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>{r.name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>{pick(r.note)}</div>
                  </div>
                  <span className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--rose)' }}>{r.price}</span>
                </div>
              ))}
            </div>
          </div>
        ) : step === 1 ? (
          <div key={`true-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 11, height: '100%' }}>
            <div className="d-box" style={{ borderColor: magpieHalf ? 'rgba(52, 211, 153, 0.42)' : 'var(--line-2)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  {pick({ zh: '实计总账（实时重算 · 原始日志零改动）', en: 'True Billed Spend (live recalculation)' })}
                </span>
                <span className="d-badge d-badge--emerald">
                  {magpieHalf
                    ? pick({ zh: '已挤干 ¥50.76 虚高', en: 'Adjusted -¥50.76' })
                    : pick({ zh: '正在还原真账…', en: 'Reconciling…' })}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 12 }}>
                <span className="mono" style={{ fontSize: 34, fontWeight: 900, color: 'var(--amber-bright)', transition: 'color 0.3s' }}>
                  ¥{step1Total.toFixed(2)}
                </span>
                {step1Total < 102.9 && (
                  <span className="mono" style={{ fontSize: 14, color: 'var(--faint)', textDecoration: 'line-through' }}>
                    ¥103.00
                  </span>
                )}
              </div>
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              <div className={`d-row ${zhipuOff ? 'd-row--excluded' : ''}`}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>zai-coding-cn</span>
                    <span className="d-badge d-badge--muted">{pick({ zh: '包月', en: 'Flat-rate' })}</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    {zhipuOff ? pick({ zh: '已排除计费（保留目录参考 ¥19.60）', en: 'Excluded (ref ¥19.60 kept)' }) : pick({ zh: '当前按目录价计入', en: 'Included at list price' })}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>{zhipuOff ? '¥0.00' : '¥19.60'}</span>
                  <span className={`d-switch ${!zhipuOff ? 'is-on' : ''}`} />
                </div>
              </div>

              <div className={`d-row ${kimiOff ? 'd-row--excluded' : ''}`}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>kimi-for-coding</span>
                    <span className="d-badge d-badge--muted">{pick({ zh: '包月', en: 'Flat-rate' })}</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    {kimiOff ? pick({ zh: '已排除计费（保留目录参考 ¥10.12）', en: 'Excluded (ref ¥10.12 kept)' }) : pick({ zh: '当前按目录价计入', en: 'Included at list price' })}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>{kimiOff ? '¥0.00' : '¥10.12'}</span>
                  <span className={`d-switch ${!kimiOff ? 'is-on' : ''}`} />
                </div>
              </div>

              <div className={`d-row ${magpieHalf ? 'd-row--highlight' : ''}`}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span className="mono" style={{ fontSize: 12.5, fontWeight: 700 }}>magpie-relay</span>
                    <span className={`d-badge ${magpieHalf ? 'd-badge--amber' : 'd-badge--muted'}`}>
                      {magpieHalf ? '×0.5' : '×1.0'}
                    </span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                    {magpieHalf ? pick({ zh: '自定义 0.5× 倍率生效（原价 ¥42.08）', en: 'Custom 0.5× multiplier active' }) : pick({ zh: '默认 1× 目录价', en: 'Default 1× rate' })}
                  </div>
                </div>
                <span className="mono" style={{ fontSize: 13.5, fontWeight: 800, color: magpieHalf ? 'var(--amber-bright)' : 'var(--text)' }}>
                  {magpieHalf ? '¥21.04' : '¥42.08'}
                </span>
              </div>
            </div>

            {phase >= 4 && (
              <div className="d-toast">
                <span style={{ color: 'var(--emerald)', fontWeight: 900 }}>✓</span>
                <span>{pick({ zh: '真账还原完成：¥103.00 → ¥52.24（随时可逆）', en: 'True spend restored: ¥103.00 → ¥52.24' })}</span>
              </div>
            )}
          </div>
        ) : (
          <div key={`peak-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 14, height: '100%' }}>
            <div className="d-box">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 6 }}>
                <span className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
                  DeepSeek V4 · UTC+8 {holidayMode ? pick({ zh: '法定节假日 / 周末', en: 'Holiday / Weekend' }) : pick({ zh: '工作日峰谷分时', en: 'Weekday Peak Windows' })}
                </span>
                <span className={`d-badge ${holidayMode ? 'd-badge--emerald' : 'd-badge--amber'}`}>
                  {holidayMode ? pick({ zh: '全天谷时 ×1', en: 'All-day Off-Peak ×1' }) : pick({ zh: '09–12 / 14–18 峰时 ×2', en: 'Peak ×2 active' })}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 118, paddingTop: 10 }}>
                {PEAK_HOURS.map((bar) => {
                  const isAmber = !holidayMode && bar.peak
                  const h = holidayMode && bar.peak ? Math.round(bar.val * 0.55) : bar.val
                  return (
                    <div key={bar.h} style={{ flex: 1, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: 5 }}>
                      <div
                        style={{
                          width: '100%',
                          height: `${h}%`,
                          borderRadius: '5px 5px 2px 2px',
                          background: isAmber ? 'linear-gradient(180deg, #fbbf24, #f59e0b)' : 'linear-gradient(180deg, #34d399, #10b981)',
                          transition: 'height 0.55s cubic-bezier(0.22, 1, 0.36, 1), background 0.4s ease',
                        }}
                      />
                      <span className="mono" style={{ fontSize: 10, color: isAmber ? 'var(--amber-bright)' : 'var(--dim)' }}>
                        {bar.h}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div className="d-box">
                <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>{pick({ zh: '峰时占比', en: 'Peak share' })}</div>
                <div className="mono" style={{ fontSize: 22, fontWeight: 800, color: holidayMode ? 'var(--emerald)' : 'var(--amber-bright)', marginTop: 4 }}>
                  {holidayMode ? '0%' : '64%'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {holidayMode ? pick({ zh: '日历命中法定假日', en: 'Holiday calendar matched' }) : pick({ zh: '逐请求按时间戳判定', en: 'Per-request timestamp' })}
                </div>
              </div>
              <div className="d-box">
                <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>{pick({ zh: '错峰可省 / 已省', en: 'Off-peak savings' })}</div>
                <div className="mono" style={{ fontSize: 22, fontWeight: 800, color: 'var(--emerald)', marginTop: 4 }}>
                  ¥15.60
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                  {holidayMode ? pick({ zh: '今日全天直接省一半', en: 'Half rate all day today' }) : pick({ zh: '底栏倒计时 18m 进谷时', en: '18m until off-peak' })}
                </div>
              </div>
            </div>

            <div className="d-composer" style={{ borderRadius: 12, border: '1px solid var(--line)', marginTop: 'auto' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="mono" style={{ fontSize: 13, fontWeight: 800 }}>¥1.48</span>
                <span className={`d-badge ${holidayMode ? 'd-badge--emerald' : 'd-badge--amber'}`}>
                  {holidayMode ? pick({ zh: '谷时 · 节假日全天', en: 'Off-Peak · Holiday' }) : pick({ zh: '峰时 ×2 · 18m 后转谷', en: 'Peak ×2 · 18m left' })}
                </span>
              </div>
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>deepseek-v4</span>
            </div>
          </div>
        )}
      </DemoStage>
    </div>
  )
}
