import type { ReactNode } from 'react'
import { Pause, RotateCcw } from 'lucide-react'
import { DEMO } from '../../config/copy'
import type { Lang } from '../../config/site'
import { usePick } from '../../i18n'

export interface StageStep {
  label: Record<Lang, string>
  tone?: 'bad' | 'good' | 'amber' | 'step'
}

interface DemoStageProps {
  title: ReactNode
  steps: StageStep[]
  step: number
  auto: boolean
  cycle: number
  duration: number
  onStep: (s: number) => void
  onReplay: () => void
  children: ReactNode
  caption?: ReactNode
}

export function DemoStage({
  title,
  steps,
  step,
  auto,
  cycle,
  duration,
  onStep,
  onReplay,
  children,
  caption,
}: DemoStageProps) {
  const pick = usePick()
  return (
    <div className="stage">
      <div className="stage__top">
        <span
          className="mono"
          style={{
            fontSize: 12,
            color: 'var(--dim)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {title}
        </span>
        <div className="seg" role="tablist">
          {steps.map((s, i) => (
            <button
              key={i}
              role="tab"
              aria-selected={i === step}
              className={`${i === step ? 'is-active' : ''} is-${s.tone ?? 'step'}`}
              onClick={() => onStep(i)}
            >
              {pick(s.label)}
            </button>
          ))}
        </div>
      </div>

      <div className="stage__body">{children}</div>

      <div className="stage__foot">
        <span style={{ display: 'inline-flex', alignItems: 'center', minWidth: 0 }}>
          {auto ? (
            <>
              <span className="live-dot" />
              {pick(DEMO.autoplay)}
            </>
          ) : (
            <>
              <Pause size={11} style={{ marginRight: 6 }} />
              {pick(DEMO.paused)}
            </>
          )}
          {caption && <span style={{ marginLeft: 10, color: 'var(--muted)' }}>{caption}</span>}
        </span>
        <button className="icon-btn" style={{ height: 26, fontSize: 12 }} onClick={onReplay}>
          <RotateCcw size={12} /> {pick(DEMO.replay)}
        </button>
      </div>

      {auto && (
        <div
          key={`${cycle}-${step}`}
          className="progress-bar"
          style={{ width: '100%', animation: `grow ${duration}ms linear both` }}
        />
      )}
    </div>
  )
}
