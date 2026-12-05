/**
 * Whitelisted static JSON dot paths (node half): the declarative extraction
 * vocabulary user-configured custom balance endpoints read their figures
 * with. It is deliberately NOT a JSONPath dialect and NOT an expression
 * engine — a path is a fixed sequence of own-property names and
 * non-negative array indexes, parsed by a hand-written scanner that accepts
 * nothing outside that grammar. No `eval`, no `new Function`, no regex
 * backtracking surface and no third-party evaluator: a config file can
 * never become code.
 *
 * Prototype-chain keywords (`__proto__`, `prototype`, `constructor`) are
 * refused at parse time, and the runtime walk reads OWN properties only, so
 * a path can never reach into an object's prototype (`toString`,
 * `__proto__`) or a polluted `Object.prototype`.
 *
 * @module token-usage/quota/json-path
 */

/** One hop of a parsed path: an own property name or an array index. */
export type JsonPathSegment =
  | { kind: 'prop'; key: string }
  | { kind: 'index'; index: number }

/** Longest path text accepted (characters). */
export const MAX_JSON_PATH_LENGTH = 256
/** Most segments (property names + indexes) one path may hold. */
export const MAX_JSON_PATH_SEGMENTS = 16

/** Property-name keywords that would walk the prototype chain. */
const PROTOTYPE_KEYWORDS = new Set(['__proto__', 'prototype', 'constructor'])

/** Property name start: a letter, `_` or `$`. */
function isNameStart(char: string): boolean {
  return /[A-Za-z_$]/u.test(char)
}

/** Property name continuation: a letter, digit, `_`, `$` or `-`. */
function isNamePart(char: string): boolean {
  return /[A-Za-z0-9_$-]/u.test(char)
}

/** A single ASCII decimal digit. */
function isDigit(char: string): boolean {
  return char >= '0' && char <= '9'
}

/** Fail with a message naming the offending path and the reason. */
function reject(path: string, reason: string): never {
  throw new Error(`invalid JSON path ${JSON.stringify(path)}: ${reason}`)
}

/**
 * Parse one whitelisted static dot path.
 *
 * Accepted shapes: plain property chains (`balance`, `data.total_available`,
 * `a.b-c.d_1`), property chains with array indexes (`data.items[0].total`,
 * `matrix[0][1].amount`) and root-array walks (`[0].balance`, `[0][2]`).
 * Property names match `[A-Za-z_$][A-Za-z0-9_$-]*`; indexes are canonical
 * non-negative decimal integers inside the safe-integer range.
 *
 * Everything else throws — leading/trailing/duplicate dots, empty or
 * unclosed brackets, negative / fractional / blank / plus-prefixed indexes,
 * leading zeros, wildcards, filters, calls, quotes, `$` roots, semicolons,
 * backslashes, prototype-chain keywords, blank text, text longer than
 * {@link MAX_JSON_PATH_LENGTH} and paths longer than
 * {@link MAX_JSON_PATH_SEGMENTS} segments.
 * @param path - the configured path text.
 * @returns the parsed segments, in walk order.
 * @throws Error when the text is not a whitelisted static dot path.
 */
export function parseJsonPath(path: string): readonly JsonPathSegment[] {
  if (typeof path !== 'string') reject(String(path), 'must be a string')
  if (path === '') reject(path, 'must not be empty')
  if (path !== path.trim()) reject(path, 'must not carry leading or trailing whitespace')
  if (path.length > MAX_JSON_PATH_LENGTH) {
    reject(path, `must be at most ${String(MAX_JSON_PATH_LENGTH)} characters`)
  }

  const segments: JsonPathSegment[] = []
  let cursor = 0
  // True right after a `.` separator: the next segment must be a property
  // name, so `a.[0]` and `a..b` both fail.
  let expectName = false
  while (cursor < path.length) {
    const char = path[cursor] as string
    if (char === '[') {
      if (expectName) reject(path, 'an array index cannot follow a dot separator')
      const digitsStart = cursor + 1
      let digitsEnd = digitsStart
      while (digitsEnd < path.length && isDigit(path[digitsEnd] as string)) digitsEnd += 1
      const digits = path.slice(digitsStart, digitsEnd)
      if (digits === '') reject(path, 'array indexes must be non-negative decimal integers')
      if (path[digitsEnd] !== ']') reject(path, 'array indexes must be closed with "]"')
      if (digits.length > 1 && digits.startsWith('0')) reject(path, 'array indexes must not carry leading zeros')
      const index = Number(digits)
      if (!Number.isSafeInteger(index)) reject(path, 'array index is outside the safe integer range')
      segments.push({ kind: 'index', index })
      cursor = digitsEnd + 1
    } else if (isNameStart(char)) {
      let end = cursor + 1
      while (end < path.length && isNamePart(path[end] as string)) end += 1
      const key = path.slice(cursor, end)
      if (key === '$') reject(path, 'the "$" root expression is not supported')
      if (PROTOTYPE_KEYWORDS.has(key.toLowerCase())) {
        reject(path, `the prototype-chain keyword "${key}" is not allowed`)
      }
      segments.push({ kind: 'prop', key })
      cursor = end
    } else {
      reject(path, `unexpected character ${JSON.stringify(char)}`)
    }
    expectName = false
    if (cursor < path.length) {
      const separator = path[cursor] as string
      if (separator === '.') {
        cursor += 1
        expectName = true
      } else if (separator !== '[') {
        reject(path, `unexpected character ${JSON.stringify(separator)}`)
      }
    }
  }
  if (expectName) reject(path, 'must not end with a dot separator')
  if (segments.length === 0) reject(path, 'must name at least one segment')
  if (segments.length > MAX_JSON_PATH_SEGMENTS) {
    reject(path, `must hold at most ${String(MAX_JSON_PATH_SEGMENTS)} segments`)
  }
  return segments
}

/**
 * Walk one parsed path over a decoded JSON value.
 *
 * A property hop requires a non-array object that OWNS the key (prototype
 * properties such as `toString` read undefined); an index hop requires an
 * array whose length covers it. Any mismatch — a missing key, a wrong type,
 * an out-of-range index — reads `undefined` rather than throwing, so the
 * caller decides whether a missing figure is a parse failure.
 * @param root - the decoded JSON body.
 * @param segments - the segments {@link parseJsonPath} produced.
 * @returns the value at the path, or undefined.
 */
export function extractJsonPath(root: unknown, segments: readonly JsonPathSegment[]): unknown {
  let current: unknown = root
  for (const segment of segments) {
    if (segment.kind === 'prop') {
      if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined
      if (!Object.prototype.hasOwnProperty.call(current, segment.key)) return undefined
      current = (current as Record<string, unknown>)[segment.key]
      continue
    }
    if (!Array.isArray(current)) return undefined
    if (!Number.isInteger(segment.index) || segment.index < 0 || segment.index >= current.length) return undefined
    current = current[segment.index]
  }
  return current
}
