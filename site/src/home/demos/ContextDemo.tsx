import { useEffect, useState } from 'react'
import { useInView } from '../../components/common'
import { usePick } from '../../i18n'
import { DemoStage, type StageStep } from './DemoStage'
import { useStepper } from './useStepper'

const STEPS: StageStep[] = [
  { label: { zh: '没装插件', en: 'Without' }, tone: 'bad' },
  { label: { zh: '5桶体检+公式', en: '5-Bucket' }, tone: 'amber' },
  { label: { zh: '压缩+省流', en: 'Compact' }, tone: 'good' },
]
const DURATIONS = [5200, 5400, 5800]

const BUCKETS = [
  { id: 'sys', label: { zh: '系统提示', en: 'System' }, color: '#60a5fa', before: 10, after: 16 },
  { id: 'tooldef', label: { zh: '工具定义', en: 'Schemas' }, color: '#a78bfa', before: 12, after: 18 },
  { id: 'chat', label: { zh: '对话注入', en: 'Chat' }, color: '#34d399', before: 22, after: 35 },
  { id: 'reason', label: { zh: '思考过程', en: 'Reasoning' }, color: '#fbbf24', before: 15, after: 13 },
  { id: 'toolres', label: { zh: '工具/MCP 返回', en: 'Tool outputs' }, color: '#fb7185', before: 41, after: 18 },
]

export function ContextDemo() {
  const pick = usePick()
  const [ref, inView] = useInView<HTMLDivElement>({ threshold: 0.3 })
  const { step, auto, cycle, goTo, replay, duration } = useStepper(DURATIONS, inView)
  const [phase, setPhase] = useState(0)

  useEffect(() => {
    setPhase(0)
    const marks =
      step === 0
        ? [700, 1700, 2700]
        : step === 1
          ? [600, 1700]
          : [700, 1900, 3000]
    const timers = marks.map((ms, idx) => window.setTimeout(() => setPhase(idx + 1), ms))
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [step, cycle])

  const compacted = step === 2 && phase >= 1
  const imgSaved = step === 2 && phase >= 2
  const occ = compacted ? 53.8 : 85.9

  return (
    <div ref={ref}>
      <DemoStage
        title={pick({ zh: '上下文健康体检 (Beta) · 脱敏元数据', en: 'Context Health (Beta) · Redacted' })}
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
            <div className={`d-box ${phase >= 2 ? 'd-box--bad' : ''}`}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 8 }}>
                <span style={{ color: 'var(--muted)' }}>{pick({ zh: '会话上下文窗口占用', en: 'Context window occupancy' })}</span>
                <span className="mono" style={{ fontWeight: 800, color: 'var(--rose)' }}>
                  {phase >= 2 ? '116.8k / 128k (91.2%)' : '98.4k / 128k (76.8%)'}
                </span>
              </div>
              <div style={{ height: 14, borderRadius: 999, background: 'rgba(255,255,255,0.06)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: phase >= 2 ? '91.2%' : '76.8%',
                    height: '100%',
                    background: 'linear-gradient(90deg, #f59e0b, #fb7185)',
                    transition: 'width 0.8s ease',
                  }}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gap: 8 }}>
              {[
                { k: 'mcp__browser_snapshot', msg: { zh: '陈旧 DOM 树在后续 9 轮被反复重读 · 额外消耗 41.2k tok', en: 'Stale DOM re-read 9 turns · +41.2k extra tok' }, d: 250 },
                { k: 'read_file (lockfile)', msg: { zh: '大文件片段持续占位，无从得知谁在拖慢响应', en: 'Large output lingers with zero visibility' }, d: 750 },
                { k: '3 × 4K 界面截图原图', msg: { zh: '36.64 MB 原图直传，自建代理服务器上传带宽直接打满', en: '36.64 MB raw images saturate self-hosted gateway' }, d: 1300 },
              ].map((it) => (
                <div key={it.k} className="d-row d-line" style={{ animationDelay: `${it.d}ms`, borderColor: 'rgba(251, 113, 133, 0.25)' }}>
                  <div>
                    <div className="mono" style={{ fontSize: 12, fontWeight: 700, color: '#fda4af' }}>{it.k}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{pick(it.msg)}</div>
                  </div>
                  <span className="d-badge d-badge--rose">DRAG</span>
                </div>
              ))}
            </div>

            {phase >= 3 && (
              <div className="d-line" style={{ marginTop: 'auto', fontSize: 12, color: 'var(--rose)', textAlign: 'center' }}>
                {pick({ zh: '✕ 黑盒触发截断，响应越来越慢、每轮越来越贵', en: '✕ Opaque truncation — slower replies, pricier turns' })}
              </div>
            )}
          </div>
        ) : step === 1 ? (
          <div key={`xray-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
            <div className="d-box">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 8 }}>
                <span style={{ color: 'var(--muted)' }}>{pick({ zh: '5 桶上下文构成拆解', en: '5-bucket composition breakdown' })}</span>
                <span className="mono" style={{ fontWeight: 800, color: 'var(--amber-bright)' }}>109.9k / 128k (85.9%)</span>
              </div>
              <div className="d-bucket-bar">
                {BUCKETS.map((b) => (
                  <div
                    key={b.id}
                    className="d-bucket-seg"
                    style={{
                      width: `${(b.before * 85.9) / 100}%`,
                      background: b.color,
                    }}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                {BUCKETS.map((b) => (
                  <span key={b.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--text-2)' }}>
                    <i style={{ width: 7, height: 7, borderRadius: 99, background: b.color, display: 'inline-block' }} />
                    {pick(b.label)} <b className="mono">{b.before}%</b>
                  </span>
                ))}
              </div>
            </div>

            {phase >= 1 && (
              <div className="d-box d-line" style={{ borderColor: 'rgba(245, 158, 11, 0.35)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 700 }}>{pick({ zh: '自动压缩触发线公式（全参数透明）', en: 'Auto-compaction formula (transparent)' })}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--amber-bright)' }}>T = 108,800 tok</span>
                </div>
                <div className="mono" style={{ textAlign: 'center', padding: '7px 10px', borderRadius: 8, background: 'rgba(245, 158, 11, 0.1)', color: 'var(--amber-bright)', fontSize: 14, fontWeight: 700 }}>
                  T = ⌊min(W · R, W − O − H)⌋
                </div>
              </div>
            )}

            {phase >= 2 && (
              <div className="d-row d-line" style={{ marginTop: 'auto', borderColor: 'rgba(251, 113, 133, 0.38)', background: 'rgba(251, 113, 133, 0.06)' }}>
                <div>
                  <div className="mono" style={{ fontSize: 12, fontWeight: 700 }}>
                    #1 mcp__browser_snapshot · <span style={{ color: 'var(--rose)' }}>41.2k tok</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    {pick({ zh: '陈旧工具输出排行第一 · 仅保留脱敏摘要不存正文', en: 'Top stale re-read · privacy-redacted metadata only' })}
                  </div>
                </div>
                <span className="d-badge d-badge--rose">TOP DRAG</span>
              </div>
            )}
          </div>
        ) : (
          <div key={`opt-${cycle}`} style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%' }}>
            <div className="d-box" style={{ borderColor: compacted ? 'rgba(52, 211, 153, 0.42)' : 'var(--line)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 8 }}>
                <span style={{ fontWeight: 700 }}>
                  {pick({ zh: '主动压缩协同（模型自主决策 · 理由留痕）', en: 'Active Compaction (auditable savings)' })}
                </span>
                <span className="mono" style={{ fontWeight: 800, color: compacted ? 'var(--emerald)' : 'var(--rose)' }}>
                  {compacted ? '68.9k / 128k (53.8%)' : '109.9k / 128k (85.9%)'}
                </span>
              </div>
              <div className="d-bucket-bar">
                {BUCKETS.map((b) => {
                  const pct = compacted ? b.after : b.before
                  return (
                    <div
                      key={b.id}
                      className="d-bucket-seg"
                      style={{
                        width: `${(pct * occ) / 100}%`,
                        background: b.color,
                      }}
                    />
                  )
                })}
              </div>
              <div style={{ marginTop: 8, fontSize: 12, color: compacted ? 'var(--emerald)' : 'var(--dim)' }}>
                {compacted
                  ? pick({ zh: '✓ 已清理陈旧 MCP 返回体，实省 41,000 tokens，窗口回到健康区', en: '✓ Cleared stale MCP outputs — saved 41,000 tokens' })
                  : pick({ zh: '正在触发协同压缩建议…', en: 'Triggering active compaction advisory…' })}
              </div>
            </div>

            <div className="d-box" style={{ borderColor: imgSaved ? 'rgba(52, 211, 153, 0.42)' : 'var(--line)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 700 }}>
                  {pick({ zh: '请求图片无感压缩（UI 预览原图不变）', en: 'Request Image Compression (UI untouched)' })}
                </span>
                <span className={`d-badge ${imgSaved ? 'd-badge--emerald' : 'd-badge--amber'}`}>
                  {imgSaved ? '-86% ' + pick({ zh: '立省带宽', en: 'Bandwidth' }) : 'balanced'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }} className="mono">
                <span style={{ color: 'var(--muted)' }}>{pick({ zh: '上传体积', en: 'Payload' })}</span>
                <span style={{ color: imgSaved ? 'var(--emerald)' : 'var(--amber-bright)', fontWeight: 800 }}>
                  {imgSaved ? '36.64 MB → 5.12 MB' : '36.64 MB'}
                </span>
              </div>
              <div style={{ height: 10, borderRadius: 999, background: 'rgba(255,255,255,0.07)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: imgSaved ? '14%' : '100%',
                    height: '100%',
                    borderRadius: 999,
                    background: imgSaved ? 'var(--emerald)' : 'var(--amber)',
                    transition: 'width 0.75s cubic-bezier(0.22, 1, 0.36, 1), background 0.4s ease',
                  }}
                />
              </div>
            </div>

            {phase >= 3 && (
              <div className="d-toast">
                <span style={{ color: 'var(--emerald)', fontWeight: 900 }}>✓</span>
                <span>{pick({ zh: '上下文降压 -32% · 图片上传省流 31.52 MB', en: 'Context -32% · Saved 31.52 MB upload bandwidth' })}</span>
              </div>
            )}
          </div>
        )}
      </DemoStage>
    </div>
  )
}
