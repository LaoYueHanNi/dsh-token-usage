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

/** Substrings are a search aid only; server resolution determines identity. */
export function matchesPricingSearch(
  model: PricingOverviewModel,
  query: string,
  providers?: Readonly<Record<string, ProviderPricingMeta>>,
): boolean {
  if (query === '') return true
  const needle = query.toLowerCase()
  const suffix = providerSuffix(query)
  if (model.modelId.toLowerCase().includes(needle) || (model.family ?? 'other').toLowerCase().includes(needle)) {
    return true
  }
  if (suffix !== undefined && model.modelId.toLowerCase() === suffix.toLowerCase()) return true
  if (patternsOf(model).some(regex => matchesAliasPattern(regex, query) || (suffix !== undefined && matchesAliasPattern(regex, suffix)))) {
    return true
  }
  if (model.providers !== undefined && model.providers.length > 0) {
    return model.providers.some(entry => {
      const meta = providers?.[entry.providerId]
      const names = [entry.providerId, meta?.label ?? '', ...(meta?.aliases ?? [])]
      return names.some(name => name !== '' && name.toLowerCase().includes(needle))
    })
  }
  return false
}
