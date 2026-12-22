#!/usr/bin/env node
/**
 * Refresh `assets/pricing.default.json` from the upstream model-price-table feed.
 * Uses the compiled `lib/pricing.js` validator when available (fallback to basic
 * RMB envelope validation) so the bundled seed is always schema-valid.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TARGET = resolve(ROOT, 'assets/pricing.default.json')
const SOURCES = [
  'https://gitee.com/oyw125/model-price-table/raw/master/model_pricing.json',
  'https://raw.githubusercontent.com/LaoYueHanNi/model-price-table/master/model_pricing.json',
]

async function fetchFeed() {
  let lastError
  for (const url of SOURCES) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const text = await response.text()
      if (text.length > 1_048_576) throw new Error('feed exceeds 1MB limit')
      const parsed = JSON.parse(text)
      return { url, text, parsed }
    } catch (error) {
      lastError = error
      console.warn(`[update-pricing] ${url} failed:`, error instanceof Error ? error.message : String(error))
    }
  }
  throw lastError ?? new Error('all pricing sources failed')
}

const { url, text, parsed } = await fetchFeed()

let validatedVersion = typeof parsed?.version === 'number' ? parsed.version : 0
let validatedModels = Array.isArray(parsed?.models) ? parsed.models.length : 0
try {
  const pricingMod = await import(new URL('../lib/pricing.js', import.meta.url).href)
  const coerced = pricingMod.coerceCloudPricing(parsed)
  if (coerced === null) throw new Error('coerceCloudPricing rejected the fetched feed')
  validatedVersion = coerced.version
  validatedModels = coerced.models.length
} catch (error) {
  if (error instanceof Error && error.message.includes('coerceCloudPricing rejected')) throw error
  if (parsed?.currency !== 'RMB' || !Array.isArray(parsed?.models) || parsed.models.length === 0) {
    throw new Error('fetched feed is not a valid RMB pricing table')
  }
}

await mkdir(dirname(TARGET), { recursive: true })
await writeFile(TARGET, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
console.log(`[update-pricing] updated assets/pricing.default.json from ${url} (version ${validatedVersion}, ${validatedModels} models)`)
