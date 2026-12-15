/**
 * Capsule trigger button for the seasonal Annual Usage Report modal/drawer.
 *
 * Uses the DSH neutral container vocabulary with a miniature gauge emblem,
 * subtle hover lift, and an optional emerald unseen indicator dot.
 *
 * @module token-usage/client/AnnualReportButton
 */

import { useId } from 'react'
import styles from './AnnualReportButton.module.css'

export interface AnnualReportButtonProps {
  year: number
  label: string
  tooltip?: string | undefined
  unseen?: boolean | undefined
  loading?: boolean | undefined
  onClick: () => void
}

/**
 * Render the annual report launcher button matching DSH's neutral toolbar style.
 */
export function AnnualReportButton({
  year,
  label,
  tooltip,
  unseen = false,
  loading = false,
  onClick,
}: AnnualReportButtonProps) {
  const gradientId = useId()
  const arcGradientId = `${gradientId}-arc`

  return (
    <button
      type="button"
      className={loading ? `${styles.button} ${styles.loading}` : styles.button}
      title={tooltip}
      aria-busy={loading || undefined}
      disabled={loading}
      data-annual-year={year}
      onClick={onClick}
    >
      <span className={styles.shimmer} aria-hidden="true" />
      <svg
        className={styles.icon}
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <defs>
          <linearGradient
            id={arcGradientId}
            x1="4.11"
            y1="12.49"
            x2="12.5"
            y2="5.44"
            gradientUnits="userSpaceOnUse"
          >
            <stop stopColor="#34D399" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0.85" />
          </linearGradient>
        </defs>
        <circle cx="8" cy="8" r="6.5" fill="currentColor" fillOpacity="0.08" />
        <path
          d="M4.11 12.49A5.5 5.5 0 1 1 11.89 12.49"
          stroke="currentColor"
          strokeOpacity="0.26"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M4.11 12.49A5.5 5.5 0 0 1 12.5 5.44"
          stroke={`url(#${arcGradientId})`}
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <g className={styles.needle}>
          <path
            d="M8 8.6L11.1 5.5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </g>
        <circle cx="8" cy="8.6" r="1.25" fill="currentColor" />
      </svg>
      <span className={styles.label}>{label}</span>
      {unseen ? <span className={styles.unseenDot} aria-hidden="true" /> : null}
    </button>
  )
}
