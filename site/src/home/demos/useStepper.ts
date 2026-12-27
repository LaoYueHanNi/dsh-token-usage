import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 演示舞台的自动步进器：
 * - 进入视口后按 durations 自动循环推进每一幕剧情；
 * - 用户点击任意步骤后暂停自动轮播，点击「重播」恢复自动循环。
 */
export function useStepper(durations: number[], active: boolean) {
  const [step, setStep] = useState(0)
  const [auto, setAuto] = useState(true)
  const [cycle, setCycle] = useState(0)
  const timer = useRef<number | undefined>(undefined)

  useEffect(() => {
    window.clearTimeout(timer.current)
    if (!active || !auto) return
    const ms = durations[step] ?? 4200
    timer.current = window.setTimeout(() => {
      setStep((s) => {
        const next = (s + 1) % durations.length
        if (next === 0) setCycle((c) => c + 1)
        return next
      })
    }, ms)
    return () => window.clearTimeout(timer.current)
  }, [step, auto, active, durations])

  const goTo = useCallback((s: number) => {
    setAuto(false)
    setStep(s)
    setCycle((c) => c + 1)
  }, [])

  const replay = useCallback(() => {
    setAuto(true)
    setStep(0)
    setCycle((c) => c + 1)
  }, [])

  return { step, auto, cycle, goTo, replay, duration: durations[step] ?? 4200 }
}
