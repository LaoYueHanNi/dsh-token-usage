import type { ModelResolution, ProviderPricingMeta } from './wire.ts'

export interface ModelIdentity {
  modelId: string
  aliasPatterns?: readonly string[]
  providerOnly?: boolean
  providers?: readonly { providerId: string }[]
}

/** Full-name comparison only: spelling remains intact in records and displays. */
export const modelKey = (name: string): string => name.toLowerCase()

export function providerSuffix(name: string): string | undefined {
  const parts = name.split('/')
  return parts.length > 1 && parts.every(part => part !== '') ? parts.at(-1) : undefined
}

/** Split a non-empty slash-delimited route into segments; rejects empty segments. */
function routeSegments(name: string): string[] | undefined {
  if (!name.includes('/')) return undefined
  const parts = name.split('/')
  return parts.length > 1 && parts.every(part => part !== '') ? parts : undefined
}

/** Build ASCII case-folded lookup mapping every canonical provider ID and alias to its canonical ID. */
export function buildProviderIndex(
  providers?: Readonly<Record<string, Pick<ProviderPricingMeta, 'aliases'>>>,
): Map<string, string> {
  const index = new Map<string, string>()
  if (providers === undefined) return index
  for (const [id, meta] of Object.entries(providers)) {
    index.set(modelKey(id), id)
    for (const alias of meta.aliases ?? []) {
      index.set(modelKey(alias), id)
    }
  }
  return index
}

/** Normalize a raw provider key against the cloud registry and optional runtime URL-inferred aliases. */
export function normalizeProviderKey(
  providerIndex: ReadonlyMap<string, string>,
  rawProvider?: string,
  runtimeProviderAliases?: Readonly<Record<string, string>>,
): string | undefined {
  if (rawProvider === undefined || rawProvider === '') return undefined
  const folded = modelKey(rawProvider)
  const direct = providerIndex.get(folded)
  if (direct !== undefined) return direct
  if (runtimeProviderAliases !== undefined) {
    const mapped = runtimeProviderAliases[rawProvider] ?? runtimeProviderAliases[folded]
    if (mapped !== undefined) return providerIndex.get(modelKey(mapped))
  }
  return undefined
}

/** Parse the upstream portable subset rather than accepting arbitrary JS regex. */
export function compileAliasPattern(pattern: string): RegExp {
  if (!pattern.startsWith('^') || !pattern.endsWith('$')) throw new Error('alias pattern requires ^ and $')
  const body = pattern.slice(1, -1)
  let offset = 0
  function expression(depth: number): void {
    if (depth > 32) throw new Error('alias pattern nesting is too deep')
    let atoms = 0
    while (offset < body.length && body[offset] !== ')') {
      const char = body[offset++]!
      if (char === '|') {
        if (atoms === 0) throw new Error('empty alias pattern branch')
        atoms = 0
        continue
      }
      if (char === '(') {
        expression(depth + 1)
        if (body[offset++] !== ')') throw new Error('unclosed alias pattern group')
      } else if (char === '\\') {
        const literal = body[offset++]
        if (literal === undefined || /[A-Za-z0-9\s]/.test(literal)) throw new Error('alias patterns allow escaped punctuation only')
      } else if (!/[A-Za-z0-9_/:\-]/.test(char)) {
        throw new Error('unsupported alias pattern syntax')
      }
      atoms++
      if (body[offset] === '?') offset++
    }
    if (atoms === 0) throw new Error('empty alias pattern branch')
  }
  expression(0)
  if (offset !== body.length) throw new Error('unbalanced alias pattern group')
  return new RegExp(pattern, 'i')
}

/** `$` also accepts a trailing newline in JS; require a full-span match. */
export function matchesAliasPattern(regex: RegExp, name: string): boolean {
  const match = regex.exec(name)
  return match !== null && match.index === 0 && match[0].length === name.length
}

export function validateModelIdentities(models: readonly ModelIdentity[]): void {
  const ids = new Set<string>()
  for (const model of models) {
    const key = modelKey(model.modelId)
    if (ids.has(key)) throw new Error(`duplicate modelId: ${model.modelId}`)
    ids.add(key)
    const patterns = model.aliasPatterns ?? []
    if (new Set(patterns).size !== patterns.length) throw new Error(`duplicate aliasPatterns: ${model.modelId}`)
    for (const pattern of patterns) compileAliasPattern(pattern)
  }
}

export function createModelResolver(
  models: readonly ModelIdentity[],
  providers?: Readonly<Record<string, Pick<ProviderPricingMeta, 'aliases'>>>,
  runtimeProviderAliases?: Readonly<Record<string, string>>,
): (name: string, provider?: string) => ModelResolution {
  validateModelIdentities(models)
  const providerIndex = buildProviderIndex(providers)
  const ids = new Map<string, Set<string>>()
  const patterns: Array<{ modelId: string; regex: RegExp }> = []
  const metaById = new Map<string, { providerOnly: boolean; providerIds: readonly string[]; providerSet: ReadonlySet<string> }>()
  const add = (index: Map<string, Set<string>>, name: string, id: string): void => {
    const key = modelKey(name)
    const hits = index.get(key) ?? new Set<string>()
    hits.add(id)
    index.set(key, hits)
  }
  for (const model of models) {
    add(ids, model.modelId, model.modelId)
    for (const pattern of model.aliasPatterns ?? []) patterns.push({ modelId: model.modelId, regex: compileAliasPattern(pattern) })
    const providerIds = (model.providers ?? []).map(entry => entry.providerId)
    metaById.set(model.modelId, {
      providerOnly: model.providerOnly === true,
      providerIds,
      providerSet: new Set(providerIds),
    })
  }
  const cache = new Map<string, ModelResolution>()
  return (rawName, rawProvider): ModelResolution => {
    const cacheKey = rawProvider === undefined || rawProvider === '' ? rawName : `${rawName}\0${rawProvider}`
    const cached = cache.get(cacheKey)
    if (cached !== undefined) return cached

    const explicitProvider = normalizeProviderKey(providerIndex, rawProvider, runtimeProviderAliases)
    const segments = routeSegments(rawName)
    const suffix = segments !== undefined ? segments.at(-1) : undefined
    const leadingProvider = segments !== undefined
      ? normalizeProviderKey(providerIndex, segments[0]!, runtimeProviderAliases)
      : undefined
    const restAfterProvider = leadingProvider !== undefined && segments !== undefined
      ? segments.slice(1).join('/')
      : undefined

    const idCandidates: Array<[string, boolean]> = [[rawName, false]]
    if (restAfterProvider !== undefined && restAfterProvider !== rawName && restAfterProvider !== suffix) {
      idCandidates.push([restAfterProvider, true])
    }
    if (suffix !== undefined) idCandidates.push([suffix, true])

    const patternCandidates = idCandidates.map(([candidate]) => candidate)

    const finalize = (
      hits: Set<string>,
      method: NonNullable<ModelResolution['method']>,
      strippedPrefix: boolean,
    ): ModelResolution => {
      const candidates = [...hits].sort()
      if (candidates.length !== 1) {
        return { rawName, status: 'ambiguous', method, strippedPrefix, candidates }
      }
      const modelId = candidates[0]!
      const meta = metaById.get(modelId)
      const effectiveProvider = explicitProvider ?? (strippedPrefix ? leadingProvider : undefined)
      if (effectiveProvider !== undefined && meta?.providerSet.has(effectiveProvider)) {
        return {
          rawName,
          status: 'matched',
          modelId,
          providerId: effectiveProvider,
          method,
          strippedPrefix,
          candidates: [],
        }
      }
      if (meta?.providerOnly) {
        return {
          rawName,
          status: 'provider-required',
          modelId,
          availableProviders: meta.providerIds,
          method,
          strippedPrefix,
          candidates: [],
        }
      }
      return { rawName, status: 'matched', modelId, method, strippedPrefix, candidates: [] }
    }

    let result: ModelResolution | undefined
    for (const [candidate, normalized] of idCandidates) {
      const idHits = ids.get(modelKey(candidate))
      if (idHits !== undefined) {
        result = finalize(idHits, normalized ? 'normalized-id' : 'id', normalized)
        break
      }
    }
    if (result === undefined && rawName !== '') {
      const hits = new Set<string>()
      let strippedPrefix = false
      for (const { modelId, regex } of patterns) {
        for (const candidate of patternCandidates) {
          if (matchesAliasPattern(regex, candidate)) {
            hits.add(modelId)
            if (candidate !== rawName) strippedPrefix = true
          }
        }
      }
      if (hits.size > 0) result = finalize(hits, 'pattern', strippedPrefix)
    }
    result ??= { rawName, status: 'unmatched', strippedPrefix: false, candidates: [] }
    cache.set(cacheKey, result)
    return result
  }
}
