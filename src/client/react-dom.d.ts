/** Minimal ambient typing for the web shell's shared `react-dom` platform module (`createPortal`, `flushSync`). */
declare module 'react-dom' {
  import type { Key, ReactNode, ReactPortal } from 'react'

  export function createPortal(
    children: ReactNode,
    container: Element | DocumentFragment,
    key?: Key | null,
  ): ReactPortal

  export function flushSync<R>(fn: () => R): R
}
