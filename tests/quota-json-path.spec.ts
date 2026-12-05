/**
 * Whitelisted static JSON dot-path tests: the accepted grammar (property
 * chains, array indexes, root arrays), the read semantics (own properties
 * only, undefined on any type mismatch) and the security refusals —
 * expression syntax, prototype-chain keywords, over-long text and
 * over-long segment chains.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_JSON_PATH_LENGTH,
  MAX_JSON_PATH_SEGMENTS,
  extractJsonPath,
  parseJsonPath,
} from '../src/quota/json-path.ts'

/** Parse + walk in one step, as the custom adapter uses the pair. */
function read(root: unknown, path: string): unknown {
  return extractJsonPath(root, parseJsonPath(path))
}

describe('parseJsonPath — accepted grammar', () => {
  it('parses single and multi-segment property chains', () => {
    expect(parseJsonPath('balance')).toEqual([{ kind: 'prop', key: 'balance' }])
    expect(parseJsonPath('data.total_available')).toEqual([
      { kind: 'prop', key: 'data' },
      { kind: 'prop', key: 'total_available' },
    ])
  })

  it('accepts dashes, underscores and dollar signs inside names', () => {
    expect(parseJsonPath('a.b-c.d_1')).toEqual([
      { kind: 'prop', key: 'a' },
      { kind: 'prop', key: 'b-c' },
      { kind: 'prop', key: 'd_1' },
    ])
    expect(parseJsonPath('data.$id')).toEqual([
      { kind: 'prop', key: 'data' },
      { kind: 'prop', key: '$id' },
    ])
  })

  it('accepts trailing, middle and nested array indexes', () => {
    expect(parseJsonPath('balances[0]')).toEqual([
      { kind: 'prop', key: 'balances' },
      { kind: 'index', index: 0 },
    ])
    expect(parseJsonPath('data.items[0].total_balance')).toEqual([
      { kind: 'prop', key: 'data' },
      { kind: 'prop', key: 'items' },
      { kind: 'index', index: 0 },
      { kind: 'prop', key: 'total_balance' },
    ])
    expect(parseJsonPath('matrix[0][1].amount')).toEqual([
      { kind: 'prop', key: 'matrix' },
      { kind: 'index', index: 0 },
      { kind: 'index', index: 1 },
      { kind: 'prop', key: 'amount' },
    ])
  })

  it('accepts a root-array walk', () => {
    expect(parseJsonPath('[0].val')).toEqual([
      { kind: 'index', index: 0 },
      { kind: 'prop', key: 'val' },
    ])
    expect(parseJsonPath('[0][2]')).toEqual([
      { kind: 'index', index: 0 },
      { kind: 'index', index: 2 },
    ])
    expect(parseJsonPath('[12]')).toEqual([{ kind: 'index', index: 12 }])
  })

  it('accepts the length and segment ceilings exactly', () => {
    const segments = Array.from({ length: MAX_JSON_PATH_SEGMENTS }, (_, index) => `k${String(index)}`)
    expect(parseJsonPath(segments.join('.'))).toHaveLength(MAX_JSON_PATH_SEGMENTS)
    const long = `a${'b'.repeat(MAX_JSON_PATH_LENGTH - 1)}`
    expect(parseJsonPath(long)).toHaveLength(1)
  })
})

describe('extractJsonPath — reads', () => {
  const body = {
    data: {
      total_available: 12.5,
      items: [{ total_balance: '110.00' }, { total_balance: '-0.01' }],
      matrix: [[{ amount: 1 }, { amount: 2 }]],
      nested: { 'b-c': { d_1: 7 } },
    },
    balances: [3, 4, 5],
  }

  it('walks property chains, arrays and mixed hops', () => {
    expect(read(body, 'data.total_available')).toBe(12.5)
    expect(read(body, 'data.items[0].total_balance')).toBe('110.00')
    expect(read(body, 'data.items[1].total_balance')).toBe('-0.01')
    expect(read(body, 'data.matrix[0][1].amount')).toBe(2)
    expect(read(body, 'data.nested.b-c.d_1')).toBe(7)
    expect(read(body, 'balances[2]')).toBe(5)
  })

  it('walks a root array', () => {
    expect(read([{ val: 1 }, { val: 2 }], '[0].val')).toBe(1)
    expect(read([[1, 2], [3, 4]], '[1][0]')).toBe(3)
  })

  it('reads undefined for a missing key or a wrong type', () => {
    // Empty object / absent key.
    expect(read({}, 'balance')).toBeUndefined()
    expect(read(body, 'data.missing')).toBeUndefined()
    // null and primitives.
    expect(read(null, 'balance')).toBeUndefined()
    expect(read(undefined, 'balance')).toBeUndefined()
    expect(read(42, 'balance')).toBeUndefined()
    expect(read('text', 'balance')).toBeUndefined()
    // Array out of range.
    expect(read(body, 'balances[3]')).toBeUndefined()
    expect(read(body, 'data.items[5].total_balance')).toBeUndefined()
    // A property hop onto an array.
    expect(read(body, 'balances.length')).toBeUndefined()
    expect(read(body, 'data.items[0]')).toEqual({ total_balance: '110.00' })
    // An index hop onto an object.
    expect(read(body, 'data[0]')).toBeUndefined()
    // A property hop through a primitive.
    expect(read(body, 'data.total_available.deeper')).toBeUndefined()
  })

  it('reads OWN properties only — prototype members never answer', () => {
    expect(extractJsonPath({}, parseJsonPath('toString'))).toBeUndefined()
    expect(extractJsonPath({}, parseJsonPath('hasOwnProperty'))).toBeUndefined()
    expect(extractJsonPath([], parseJsonPath('length'))).toBeUndefined()
    // An own key of the same name still answers.
    expect(read({ toString: 'own' }, 'toString')).toBe('own')
  })
})

describe('parseJsonPath — refusals', () => {
  it('refuses blank and malformed text', () => {
    for (const path of ['', '   ', ' a', 'a ', '.a', 'a.', 'a..b', 'a[]', 'a[0', 'a[0]]', 'a.[0]', 'a[0]b']) {
      expect(() => parseJsonPath(path), path).toThrow()
    }
  })

  it('refuses negative, fractional, blank, plus-prefixed and padded indexes', () => {
    for (const path of ['a[-1]', 'a[1.5]', 'a[ 0]', 'a[+1]', 'a[01]', 'a[0 ]', 'a[]']) {
      expect(() => parseJsonPath(path), path).toThrow()
    }
  })

  it('refuses an index outside the safe integer range', () => {
    expect(() => parseJsonPath('a[9007199254740993]')).toThrow()
  })

  it('refuses expression syntax', () => {
    for (const path of [
      'a.b()',
      'a[?(@.x>1)]',
      'a.*',
      'a[*]',
      'eval("1")',
      'a;b',
      "a['b']",
      'a["b"]',
      'a\\b',
      '$[0]',
      '$.data',
      'a..',
      'a/b',
      'a b',
    ]) {
      expect(() => parseJsonPath(path), path).toThrow()
    }
  })

  it('refuses prototype-chain keywords anywhere in the chain', () => {
    for (const path of [
      '__proto__',
      'data.__proto__.polluted',
      'constructor.prototype',
      'a.prototype.b',
      'a.constructor',
      'a.__PROTO__',
    ]) {
      expect(() => parseJsonPath(path), path).toThrow(/prototype-chain/u)
    }
  })

  it('refuses over-long text and over-long segment chains', () => {
    expect(() => parseJsonPath(`a${'b'.repeat(MAX_JSON_PATH_LENGTH)}`)).toThrow(/characters/u)
    const segments = Array.from({ length: MAX_JSON_PATH_SEGMENTS + 1 }, (_, index) => `k${String(index)}`)
    expect(() => parseJsonPath(segments.join('.'))).toThrow(/segments/u)
  })

  it('refuses a non-string path', () => {
    expect(() => parseJsonPath(undefined as unknown as string)).toThrow()
    expect(() => parseJsonPath(42 as unknown as string)).toThrow()
  })
})
