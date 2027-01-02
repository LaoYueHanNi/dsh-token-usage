import type { PricingOverviewModel, ProviderPricingMeta } from '../wire.ts'
import { compileAliasPattern, matchesAliasPattern, providerSuffix } from '../model-resolution.ts'

const patternCache = new WeakMap<PricingOverviewModel, RegExp[]>()

function patternsOf(model: PricingOverviewModel): RegExp[] {
  let patterns = patternCache.get(model)
  if (patterns === undefined) {
    patterns = model.aliasPatterns.map(compileAliasPattern)
    patternCache.set(model, patterns)
  }
  return patterns
}

export function sortPricingModels(models: readonly PricingOverviewModel[]): PricingOverviewModel[] {
  return [...models].sort((a, b) => {
    const familyA = a.family ?? 'other', familyB = b.family ?? 'other'
    if (familyA !== familyB) return familyA < familyB ? -1 : 1
    return a.modelId < b.modelId ? -1 : a.modelId > b.modelId ? 1 : 0
  })
}

function providerNamesOf(
  providerId: string,
  providers?: Readonly<Record<string, ProviderPricingMeta>>,
): string[] {
  const meta = providers?.[providerId]
  return [providerId, meta?.label ?? '', ...(meta?.aliases ?? [])].filter(name => name !== '')
}

/** Substrings are a search aid only; server resolution determines identity. */
export function matchesPricingSearch(
  model: PricingOverviewModel,
  query: string,
  providers?: Readonly<Record<string, ProviderPricingMeta>>,
): boolean {
  if (query === '') return true
  const needle = query.toLowerCase()
  const modelIdLower = model.modelId.toLowerCase()
  const slashIdx = needle.indexOf('/')
  if (slashIdx >= 0) {
    // Direct match on modelId or full regex alias (e.g. model ids that contain `/`).
    if (modelIdLower.includes(needle) || patternsOf(model).some(regex => matchesAliasPattern(regex, query))) {
      return true
    }
    const prefix = needle.slice(0, slashIdx).trim()
    const rest = query.slice(slashIdx + 1).trim()
    const restLower = rest.toLowerCase()
    if (prefix === '') {
      if (restLower === '') return true
      return modelIdLower.includes(restLower) || patternsOf(model).some(regex => matchesAliasPattern(regex, rest))
    }
    const entries = model.providers
    if (entries === undefined || entries.length === 0) return false
    const providerMatched = entries.some(entry =>
      providerNamesOf(entry.providerId, providers).some(name => name.toLowerCase().includes(prefix)),
    )
    if (!providerMatched) return false
    if (restLower === '') return true
    const restSuffix = providerSuffix(rest)
    return modelIdLower.includes(restLower)
      || (restSuffix !== undefined && modelIdLower.includes(restSuffix.toLowerCase()))
      || patternsOf(model).some(regex =>
        matchesAliasPattern(regex, rest) || (restSuffix !== undefined && matchesAliasPattern(regex, restSuffix)),
      )
  }

  if (modelIdLower.includes(needle) || (model.family ?? 'other').toLowerCase().includes(needle)) {
    return true
  }
  if (patternsOf(model).some(regex => matchesAliasPattern(regex, query))) {
    return true
  }
  if (model.providers !== undefined && model.providers.length > 0) {
    return model.providers.some(entry =>
      providerNamesOf(entry.providerId, providers).some(name => name.toLowerCase().includes(needle)),
    )
  }
  return false
}
