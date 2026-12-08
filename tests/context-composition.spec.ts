/**
 * Second-level context composition engine (R2-a) unit tests: the integer
 * conserving allocator, tool definition grouping, system / dynamic node
 * classification, the five conservation invariants across every measurement
 * path, and the privacy red line (no prompt / schema / file body ever leaves
 * the composition output).
 */
import { describe, expect, it } from 'vitest'
import {
  allocateProportionalTokens,
  allocateSurfaceNode,
  analyzeHeaderTools,
  analyzeSystemNode,
  buildContextComposition,
  buildToolsDefBreakdown,
  classifySurfaceNode,
  classifyToolDefName,
  detectCompactionShift,
  detectInjectedSkillShift,
  detectInstructionsShift,
  detectSkillCatalogShift,
  detectSystemShift,
  detectToolsShift,
  estimateHeuristicTokens,
  estimateUserMessageTokens,
  extractInjectedDetailFacts,
  observeHeaderTools,
  observeSystemShift,
  parseHeaderToolDefs,
  scaleStaticShift,
  selectLastStaticShift,
  type BuildContextCompositionInput,
  type BuildContextCompositionResult,
} from '../src/context-composition.ts'
import { extractSessionContextFacts, type SessionEventLike } from '../src/context-health-service.ts'

/** Deterministic LCG so property-style checks never flake. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 0x1_0000_0000
  }
}

const SAMPLE_TOOLS = [
  { name: 'read', description: 'Read a file from disk.', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'bash', description: 'Run a shell command and return its output.', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  { name: 'glob', description: 'Find files by glob pattern.', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  { name: 'grep', description: 'Search file contents with a regular expression.', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  { name: 'skill', description: 'Load a reusable skill.', parameters: { type: 'object', properties: { name: { type: 'string' } } } },
  { name: 'todo_write', description: 'Record the task list.', parameters: { type: 'object', properties: { todos: { type: 'array' } } } },
  { name: 'mcp__github__list_issues', description: 'List issues of a GitHub repository.', parameters: { type: 'object', properties: { repo: { type: 'string' }, state: { type: 'string' } } } },
  { name: 'mcp__github__create_pr', description: 'Create a pull request.', parameters: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } } } },
  { name: 'mcp__linear__search', description: 'Search Linear issues.', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'my_custom_tool', description: 'A third-party plugin tool.', parameters: { type: 'object', properties: { input: { type: 'string' } } } },
]

function makeInput(overrides: Partial<BuildContextCompositionInput> = {}): BuildContextCompositionInput {
  return {
    activeTokens: 100_000,
    heuristic: {
      systemTokens: 8_000,
      toolsDefTokens: 6_000,
      conversationTokens: 30_000,
      reasoningTokens: 4_000,
      toolTokens: 52_000,
    },
    dynamic: {
      conversationTokens: 20_000,
      summaryTokens: 0,
      summaryCount: 0,
      injectedByCategory: [{ category: 'agent-instructions', count: 1, tokens: 10_000 }],
    },
    system: { rawTokens: 8_000, rawSkillCatalogTokens: 2_000, sectionCount: 5 },
    toolDefs: parseHeaderToolDefs(SAMPLE_TOOLS),
    ...overrides,
  }
}

/** The five conservation invariants every composition path must satisfy. */
function expectConservation(result: BuildContextCompositionResult): void {
  const { activeTokens, buckets, breakdown } = result
  // 1. system + tools split reconciles with the compatibility bucket.
  expect(buckets.systemAndToolsDefTokens)
    .toBe((buckets.systemPromptTokens ?? 0) + (buckets.toolsDefTokens ?? 0))
  // 2. the four first-level buckets sum strictly to the active total.
  expect(
    buckets.systemAndToolsDefTokens
    + buckets.conversationAndInjectedTokens
    + buckets.activeReasoningTokens
    + buckets.toolCallsAndResultsTokens,
  ).toBe(activeTokens)
  // 3. system detail mirrors the first-level bucket.
  expect(breakdown.fixed.system.tokens).toBe(buckets.systemPromptTokens)
  const skillCatalogTokens = breakdown.fixed.system.skillCatalogTokens
  if (skillCatalogTokens !== undefined) {
    expect(skillCatalogTokens).toBeGreaterThan(0)
    expect(skillCatalogTokens).toBeLessThanOrEqual(breakdown.fixed.system.tokens)
  }
  // 4. tool detail mirrors the first-level bucket and its groups reconcile.
  expect(breakdown.fixed.tools.tokens).toBe(buckets.toolsDefTokens)
  if (breakdown.fixed.tools.totalCount > 0) {
    expect(breakdown.fixed.tools.groups.length).toBeGreaterThan(0)
    const groupSum = breakdown.fixed.tools.groups.reduce((sum, group) => sum + group.tokens, 0)
    expect(groupSum).toBe(breakdown.fixed.tools.tokens)
  }
  expect(breakdown.fixed.tools.topTools.length).toBeLessThanOrEqual(5)
  for (const tool of breakdown.fixed.tools.topTools) {
    expect(tool.tokens).toBeLessThanOrEqual(breakdown.fixed.tools.tokens)
  }
  // 5. dynamic detail reconciles with the compatibility bucket.
  const dynamic = breakdown.dynamic
  expect(dynamic.conversationTokens + dynamic.injectedTokens + dynamic.summaryTokens)
    .toBe(buckets.conversationAndInjectedTokens)
  expect(dynamic.injectedByCategory.reduce((sum, item) => sum + item.tokens, 0))
    .toBe(dynamic.injectedTokens)
  for (const value of [
    buckets.systemAndToolsDefTokens,
    buckets.systemPromptTokens,
    buckets.toolsDefTokens,
    buckets.conversationAndInjectedTokens,
    buckets.activeReasoningTokens,
    buckets.toolCallsAndResultsTokens,
    dynamic.conversationTokens,
    dynamic.injectedTokens,
    dynamic.summaryTokens,
  ]) {
    expect(Number.isInteger(value)).toBe(true)
    expect(value).toBeGreaterThanOrEqual(0)
  }
}

describe('allocateProportionalTokens — integer conserving largest-remainder allocator', () => {
  it('keeps the total, gives zero weights nothing, and breaks ties by index', () => {
    expect(allocateProportionalTokens(10, [1, 1, 1])).toEqual([4, 3, 3])
    expect(allocateProportionalTokens(10, [0, 1, 0, 3])).toEqual([0, 3, 0, 7])
    expect(allocateProportionalTokens(7, [1, 1, 1, 1])).toEqual([2, 2, 2, 1])
    expect(allocateProportionalTokens(1, [5, 5])).toEqual([1, 0])
  })

  it('returns an all-zero array for a non-positive total or an unusable weight vector', () => {
    expect(allocateProportionalTokens(0, [1, 2, 3])).toEqual([0, 0, 0])
    expect(allocateProportionalTokens(-5, [1, 2, 3])).toEqual([0, 0, 0])
    expect(allocateProportionalTokens(Number.NaN, [1, 2])).toEqual([0, 0])
    expect(allocateProportionalTokens(100, [0, 0, 0])).toEqual([0, 0, 0])
    expect(allocateProportionalTokens(100, [-1, -2])).toEqual([0, 0])
    expect(allocateProportionalTokens(100, [])).toEqual([])
  })

  it('is deterministic and floors a fractional total', () => {
    const first = allocateProportionalTokens(1_000, [3, 7, 11, 13])
    const second = allocateProportionalTokens(1_000, [3, 7, 11, 13])
    expect(first).toEqual(second)
    expect(first.reduce((sum, share) => sum + share, 0)).toBe(1_000)
    const fractional = allocateProportionalTokens(10.7, [1, 1])
    expect(fractional.reduce((sum, share) => sum + share, 0)).toBe(Math.floor(10.7))
  })

  it('conserves the total and never funds a zero weight across randomized inputs', () => {
    const random = makeRandom(2026_12_05)
    for (let round = 0; round < 500; round += 1) {
      const size = 1 + Math.floor(random() * 9)
      const total = Math.floor(random() * 200_000)
      const weights: number[] = []
      for (let index = 0; index < size; index += 1) {
        const roll = random()
        weights.push(roll < 0.3 ? 0 : roll < 0.4 ? -Math.floor(random() * 10) : 1 + Math.floor(random() * 50_000))
      }
      const allocated = allocateProportionalTokens(total, weights)
      expect(allocated).toHaveLength(size)
      const hasPositiveWeight = weights.some(weight => weight > 0)
      // An all-non-positive weight vector is documented to yield zeros, not a total.
      expect(allocated.reduce((sum, share) => sum + share, 0)).toBe(hasPositiveWeight ? total : 0)
      for (let index = 0; index < size; index += 1) {
        const share = allocated[index] ?? -1
        expect(Number.isInteger(share)).toBe(true)
        expect(share).toBeGreaterThanOrEqual(0)
        if ((weights[index] ?? 0) <= 0) expect(share).toBe(0)
      }
    }
  })
})

describe('tool definition grouping', () => {
  it('classifies built-in core tools, MCP servers and plugin tools', () => {
    expect(classifyToolDefName('read')).toEqual({ id: 'builtin', kind: 'builtin' })
    expect(classifyToolDefName('bash')).toEqual({ id: 'builtin', kind: 'builtin' })
    expect(classifyToolDefName('terminal_run')).toEqual({ id: 'builtin', kind: 'builtin' })
    expect(classifyToolDefName('browser_subagent')).toEqual({ id: 'builtin', kind: 'builtin' })
    expect(classifyToolDefName('mcp__github__list_issues')).toEqual({
      id: 'mcp:github',
      kind: 'mcp',
      serverName: 'github',
    })
    expect(classifyToolDefName('my_custom_tool')).toEqual({ id: 'plugin', kind: 'plugin' })
  })

  it('folds tools by origin, keeps the group sum on the level-1 bucket, and truncates the heaviest list to 5', () => {
    const breakdown = analyzeHeaderTools(SAMPLE_TOOLS, 12_345)
    expect(breakdown.tokens).toBe(12_345)
    expect(breakdown.totalCount).toBe(SAMPLE_TOOLS.length)

    const byId = new Map(breakdown.groups.map(group => [group.id, group]))
    expect(byId.get('mcp:github')?.count).toBe(2)
    expect(byId.get('mcp:github')?.kind).toBe('mcp')
    expect(byId.get('mcp:github')?.serverName).toBe('github')
    expect(byId.get('mcp:linear')?.count).toBe(1)
    expect(byId.get('builtin')?.count).toBe(6)
    expect(byId.get('plugin')?.count).toBe(1)
    expect(breakdown.groups.reduce((sum, group) => sum + group.tokens, 0)).toBe(12_345)

    // Descending by tokens, ties by id.
    for (let index = 1; index < breakdown.groups.length; index += 1) {
      const previous = breakdown.groups[index - 1]!
      const current = breakdown.groups[index]!
      expect(previous.tokens).toBeGreaterThanOrEqual(current.tokens)
      if (previous.tokens === current.tokens) expect(previous.id < current.id).toBe(true)
    }

    expect(breakdown.topTools).toHaveLength(5)
    for (let index = 1; index < breakdown.topTools.length; index += 1) {
      expect(breakdown.topTools[index - 1]!.tokens).toBeGreaterThanOrEqual(breakdown.topTools[index]!.tokens)
    }
    const topNames = breakdown.topTools.map(tool => tool.name)
    expect(new Set(topNames).size).toBe(5)
    for (const name of topNames) expect(SAMPLE_TOOLS.some(tool => tool.name === name)).toBe(true)
  })

  it('tolerates malformed tool arrays and sanitizes names', () => {
    expect(parseHeaderToolDefs(undefined)).toEqual([])
    expect(parseHeaderToolDefs('not-an-array')).toEqual([])
    expect(parseHeaderToolDefs([null, 42, 'x'])).toEqual([])

    const parsed = parseHeaderToolDefs([
      { name: '  multi\nline\tname  ', description: 'x'.repeat(400) },
      { description: 'no name at all' },
      { name: `mcp__${'s'.repeat(120)}__tool` },
    ])
    expect(parsed).toHaveLength(3)
    expect(parsed[0]!.name).toBe('multi line name')
    expect(parsed[0]!.name.length).toBeLessThanOrEqual(80)
    expect(parsed[1]!.name).toBe('tool')
    expect(parsed[2]!.serverName!.length).toBeLessThanOrEqual(64)
    for (const item of parsed) expect(item.weight).toBeGreaterThanOrEqual(1)

    // Schema bodies never survive parsing: only name, group and weight remain.
    expect(JSON.stringify(parsed)).not.toContain('no name at all')
    expect(JSON.stringify(parsed)).not.toContain('xxxx')
  })

  it('keeps the level-1 token figure when the header carried no tools at all', () => {
    const breakdown = buildToolsDefBreakdown([], 4_000)
    expect(breakdown).toEqual({ tokens: 4_000, totalCount: 0, groups: [], topTools: [] })
  })
})

describe('system prompt detail', () => {
  it('counts active sections and estimates an in-prompt skill catalog section', () => {
    const analysis = analyzeSystemNode({
      turn: 1,
      step: 1,
      message: {
        role: 'system',
        source: {
          kind: 'system-prompt',
          sections: [
            { name: 'base', state: 'active', order: 0, contentIndex: 0 },
            { name: 'skill-catalog', state: 'active', order: 1, contentIndex: 1 },
            { name: 'retired-source', state: 'retired' },
          ],
        },
        content: [
          { type: 'text', text: 'You are a helpful assistant.' },
          { type: 'text', text: `<available_skills>\n${'skill-entry '.repeat(200)}\n</available_skills>` },
        ],
      },
    })
    expect(analysis.sectionCount).toBe(2)
    expect(analysis.skillCatalogTokens).toBeGreaterThan(0)
    expect(analysis.skillCatalogTokens).toBeLessThan(analysis.tokens)
  })

  it('falls back to the <available_skills> block of a legacy whole-prompt message', () => {
    const analysis = analyzeSystemNode({
      message: {
        role: 'system',
        source: { kind: 'system-prompt' },
        content: [
          { type: 'text', text: 'Base instructions.' },
          { type: 'text', text: `<available_skills>\n${'catalog '.repeat(300)}\n</available_skills>` },
        ],
      },
    })
    expect(analysis.sectionCount).toBeUndefined()
    expect(analysis.skillCatalogTokens).toBeGreaterThan(0)

    const withoutBlock = analyzeSystemNode({ message: { role: 'system', content: [{ type: 'text', text: 'Base only.' }] } })
    expect(withoutBlock.skillCatalogTokens).toBe(0)
  })
})

describe('surface node classification', () => {
  it('splits assistant blocks, keeps tool I/O out of the dynamic window, and classifies every injected category', () => {
    const assistant = classifySurfaceNode({
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'thinking', text: 't'.repeat(400) },
            { type: 'text', text: 'a'.repeat(200) },
            { type: 'tool-call', id: 'c1', name: 'read', arguments: { path: 'a.ts' } },
          ],
        },
      },
    })
    expect(assistant.buckets.reasoning).toBeGreaterThan(0)
    expect(assistant.buckets.conversation).toBeGreaterThan(0)
    expect(assistant.buckets.tool).toBeGreaterThan(0)
    expect(assistant.dynamic.conversation).toBe(assistant.buckets.conversation)
    expect(assistant.dynamic.injected).toBe(0)
    expect(assistant.dynamic.summary).toBe(0)

    const system = classifySurfaceNode({ type: 'system/message', data: { message: { content: 'sys' } } })
    expect(system.buckets.system).toBeGreaterThan(0)
    expect(system.dynamic.conversation + system.dynamic.injected + system.dynamic.summary).toBe(0)

    const toolResult = classifySurfaceNode({ type: 'tool/result', data: { message: { content: 'x'.repeat(100) } } })
    expect(toolResult.buckets.tool).toBeGreaterThan(0)
    expect(toolResult.buckets.conversation).toBe(0)

    const cases: Array<[string, string | undefined, string]> = [
      ['conversation', 'user', 'conversation'],
      ['conversation', undefined, 'conversation'],
      ['summary', 'compact-checkpoint', 'summary'],
      ['agent-instructions', 'agent-instructions', 'injected'],
      ['skill-catalog', 'skill-catalog', 'injected'],
      ['skill-invocation', 'skill-invocation', 'injected'],
      ['runtime-snapshot', 'runtime-context', 'injected'],
      ['notice-and-other', 'goal', 'injected'],
    ]
    for (const [expected, kind, bucket] of cases) {
      const node = classifySurfaceNode({
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: 'payload' }],
          ...(kind === undefined ? {} : { source: { kind } }),
        },
      })
      expect(node.dynamic.isSummary).toBe(expected === 'summary')
      if (bucket === 'conversation') {
        expect(node.dynamic.conversation).toBe(node.tokens)
        expect(node.dynamic.injectedCategory).toBeUndefined()
      } else if (bucket === 'summary') {
        expect(node.dynamic.summary).toBe(node.tokens)
      } else {
        expect(node.dynamic.injected).toBe(node.tokens)
        expect(node.dynamic.injectedCategory).toBe(expected)
      }
    }

    // `form` decides when the producer kind alone is not specific enough.
    expect(classifySurfaceNode({
      type: 'user/message',
      data: { source: { kind: 'some-producer', form: 'catalog' }, content: 'c' },
    }).dynamic.injectedCategory).toBe('skill-catalog')
    expect(classifySurfaceNode({
      type: 'user/message',
      data: { source: { kind: 'some-producer', form: 'snapshot' }, content: 'c' },
    }).dynamic.injectedCategory).toBe('runtime-snapshot')

    const developer = classifySurfaceNode({
      type: 'developer/message',
      data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: 'tool added' }] } },
    })
    expect(developer.dynamic.injectedCategory).toBe('developer')
    expect(developer.dynamic.injected).toBe(developer.tokens)

    const compactionSummary = classifySurfaceNode({ type: 'compaction/summary', data: { summary: 'compacted' } })
    expect(compactionSummary.dynamic.isSummary).toBe(true)
    expect(compactionSummary.dynamic.summary).toBe(compactionSummary.tokens)
  })

  it('re-splits one node onto its official token figure without losing dynamic tokens', () => {
    const node = classifySurfaceNode({
      type: 'user/message',
      data: { source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'x'.repeat(4_000) }] },
    })
    const allocated = allocateSurfaceNode(node, 9_999)
    expect(allocated.buckets.system + allocated.buckets.conversation + allocated.buckets.reasoning + allocated.buckets.tool)
      .toBe(9_999)
    expect(allocated.dynamic.injected).toBe(allocated.buckets.conversation)
    expect(allocated.dynamic.injectedCategory).toBe('agent-instructions')

    const zero = allocateSurfaceNode(node, 0)
    expect(zero.buckets.conversation).toBe(0)
    expect(zero.dynamic.injected).toBe(0)
  })
})

describe('buildContextComposition — five conservation invariants on every path', () => {
  it('official projection: keeps the host system / tools figures verbatim when they fit', () => {
    const result = buildContextComposition(makeInput({
      hostProjection: { systemTokens: 8_000, toolsTokens: 6_000, messageTokens: 86_000 },
    }))
    expectConservation(result)
    expect(result.breakdown.staticBasis).toBe('official-projection')
    expect(result.buckets.systemPromptTokens).toBe(8_000)
    expect(result.buckets.toolsDefTokens).toBe(6_000)
    expect(result.buckets.systemAndToolsDefTokens).toBe(14_000)
    expect(result.breakdown.fixed.system.skillCatalogTokens).toBe(2_000)
    expect(result.breakdown.fixed.system.sectionCount).toBe(5)
    expect(result.breakdown.dynamic.injectedByCategory).toEqual([
      { category: 'agent-instructions', count: 1, tokens: expect.any(Number) },
    ])
  })

  it('official projection over budget: scales the static base down onto the active total', () => {
    const result = buildContextComposition(makeInput({
      activeTokens: 10_000,
      hostProjection: { systemTokens: 9_000, toolsTokens: 6_000, messageTokens: 1_000 },
    }))
    expectConservation(result)
    expect(result.breakdown.staticBasis).toBe('official-projection')
    expect(result.buckets.systemPromptTokens! + result.buckets.toolsDefTokens!).toBe(10_000)
    expect(result.buckets.conversationAndInjectedTokens).toBe(0)
    expect(result.buckets.activeReasoningTokens).toBe(0)
    expect(result.buckets.toolCallsAndResultsTokens).toBe(0)
  })

  it('heuristic fallback: allocates all five buckets from the surface weights', () => {
    const result = buildContextComposition(makeInput())
    expectConservation(result)
    expect(result.breakdown.staticBasis).toBe('heuristic-fallback')
    expect(result.buckets.systemPromptTokens).toBe(8_000)
    expect(result.buckets.toolsDefTokens).toBe(6_000)
    expect(result.breakdown.fixed.tools.groups.reduce((sum, group) => sum + group.tokens, 0))
      .toBe(result.buckets.toolsDefTokens)
  })

  it('pure record fallback: no events at all keeps everything in conversation', () => {
    const result = buildContextComposition({
      activeTokens: 42_000,
      heuristic: {
        systemTokens: 0,
        toolsDefTokens: 0,
        conversationTokens: 0,
        reasoningTokens: 0,
        toolTokens: 0,
      },
      dynamic: { conversationTokens: 0, summaryTokens: 0, summaryCount: 0, injectedByCategory: [] },
      system: { rawTokens: 0, rawSkillCatalogTokens: 0 },
      toolDefs: [],
    })
    expectConservation(result)
    expect(result.breakdown.staticBasis).toBe('heuristic-fallback')
    expect(result.buckets).toMatchObject({
      systemAndToolsDefTokens: 0,
      systemPromptTokens: 0,
      toolsDefTokens: 0,
      conversationAndInjectedTokens: 42_000,
      activeReasoningTokens: 0,
      toolCallsAndResultsTokens: 0,
    })
    expect(result.breakdown.dynamic).toEqual({
      conversationTokens: 42_000,
      injectedTokens: 0,
      injectedByCategory: [],
      summaryTokens: 0,
      summaryCount: 0,
    })
    expect(result.breakdown.fixed.tools).toEqual({ tokens: 0, totalCount: 0, groups: [], topTools: [] })
    expect(result.breakdown.fixed.system.skillCatalogTokens).toBeUndefined()
    expect(result.breakdown.fixed.system.sectionCount).toBeUndefined()
  })

  it('zero active tokens: every bucket collapses to zero', () => {
    const empty = buildContextComposition(makeInput({ activeTokens: 0 }))
    expectConservation(empty)
    expect(empty.buckets.systemAndToolsDefTokens).toBe(0)
    expect(empty.buckets.conversationAndInjectedTokens).toBe(0)

    const withProjection = buildContextComposition(makeInput({
      activeTokens: 0,
      hostProjection: { systemTokens: 8_000, toolsTokens: 6_000, messageTokens: 0 },
    }))
    expectConservation(withProjection)
    expect(withProjection.breakdown.staticBasis).toBe('official-projection')
    expect(withProjection.buckets.systemAndToolsDefTokens).toBe(0)

    const negative = buildContextComposition(makeInput({ activeTokens: -500 }))
    expectConservation(negative)
    expect(negative.activeTokens).toBe(0)
  })

  it('holds the invariants across randomized inputs on every path', () => {
    const random = makeRandom(7_777)
    for (let round = 0; round < 300; round += 1) {
      const activeTokens = Math.floor(random() * 400_000)
      const useProjection = random() < 0.5
      const dynamicSum = random() < 0.2
      const input: BuildContextCompositionInput = {
        activeTokens,
        ...(useProjection
          ? {
            hostProjection: {
              systemTokens: Math.floor(random() * 60_000),
              toolsTokens: Math.floor(random() * 60_000),
              messageTokens: Math.floor(random() * 200_000),
            },
          }
          : {}),
        heuristic: {
          systemTokens: Math.floor(random() * 20_000),
          toolsDefTokens: Math.floor(random() * 20_000),
          conversationTokens: dynamicSum ? 0 : Math.floor(random() * 60_000),
          reasoningTokens: dynamicSum ? 0 : Math.floor(random() * 9_000),
          toolTokens: dynamicSum ? 0 : Math.floor(random() * 120_000),
        },
        dynamic: {
          conversationTokens: dynamicSum ? 0 : Math.floor(random() * 40_000),
          summaryTokens: dynamicSum ? 0 : Math.floor(random() * 20_000),
          summaryCount: dynamicSum ? 0 : Math.floor(random() * 3),
          injectedByCategory: dynamicSum
            ? []
            : [
              { category: 'agent-instructions', count: 1, tokens: Math.floor(random() * 9_000) },
              { category: 'skill-catalog', count: 1, tokens: Math.floor(random() * 9_000) },
              { category: 'developer', count: 2, tokens: Math.floor(random() * 9_000) },
            ],
        },
        system: {
          rawTokens: Math.floor(random() * 20_000),
          rawSkillCatalogTokens: Math.floor(random() * 5_000),
          ...(random() < 0.5 ? { sectionCount: Math.floor(random() * 12) } : {}),
        },
        toolDefs: random() < 0.3 ? [] : parseHeaderToolDefs(SAMPLE_TOOLS),
      }
      expectConservation(buildContextComposition(input))
    }
  })

  it('carries the latest significant static shift verbatim', () => {
    const shift = { reason: 'tools-changed' as const, seq: 12, deltaTokens: 6_400, toolCountDelta: 14 }
    const result = buildContextComposition(makeInput({ lastStaticShift: shift }))
    expect(result.breakdown.lastStaticShift).toEqual(shift)
    expect(buildContextComposition(makeInput()).breakdown.lastStaticShift).toBeUndefined()
  })

  it('populates per-group tool lists, system sections, and metadata-only injected entries without leaking prose', () => {
    const SECRET_PROSE = 'SUPER_SECRET_INSTRUCTION_BODY'
    const SECRET_SKILL_DESC = 'SUPER_SECRET_SKILL_DESCRIPTION'
    const SECRET_SNAP_TEXT = 'SUPER_SECRET_SNAPSHOT_TEXT'

    const sysAnalysis = analyzeSystemNode({
      message: {
        source: {
          kind: 'system-prompt',
          sections: [
            { name: 'core-rules', state: 'active', order: 0, contentIndex: 0 },
            { name: 'skill-catalog', state: 'active', order: 1, contentIndex: 1 },
            { name: 'retired-part', state: 'retired' },
          ],
        },
        content: [
          { type: 'text', text: SECRET_PROSE.repeat(20) },
          { type: 'text', text: 'skill index '.repeat(40) },
        ],
      },
    })
    expect(sysAnalysis.sections?.map(s => s.name)).toEqual(['core-rules', 'skill-catalog'])

    const inst1 = extractInjectedDetailFacts({
      type: 'user/message',
      data: {
        source: {
          kind: 'agent-instructions',
          form: 'instructions',
          changes: [
            { action: 'set', scope: 'global', path: '~/.agents/AGENTS.md' },
            { action: 'set', scope: 'repo', path: 'd:/Code/app/AGENTS.md' },
          ],
        },
        content: [{ type: 'text', text: SECRET_PROSE }],
      },
    }, 'agent-instructions', 1_200)
    const inst2 = extractInjectedDetailFacts({
      type: 'user/message',
      data: {
        source: {
          kind: 'agent-instructions',
          form: 'instructions',
          changes: [{ action: 'remove', scope: 'repo', path: 'd:/Code/app/AGENTS.md' }],
        },
      },
    }, 'agent-instructions', 100)

    const catalog = extractInjectedDetailFacts({
      type: 'user/message',
      data: {
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [
            { name: 'decision-records', description: SECRET_SKILL_DESC },
            { name: 'oyw-commit-style', description: SECRET_SKILL_DESC },
          ],
        },
      },
    }, 'skill-catalog', 900)

    const snap = extractInjectedDetailFacts({
      type: 'user/message',
      data: {
        source: {
          kind: 'runtime-context',
          form: 'snapshot',
          sections: [
            { name: 'working-directory', text: SECRET_SNAP_TEXT },
            { name: 'time-context', text: SECRET_SNAP_TEXT.repeat(3) },
          ],
        },
      },
    }, 'runtime-snapshot', 800)

    const result = buildContextComposition(makeInput({
      system: {
        rawTokens: sysAnalysis.tokens,
        rawSkillCatalogTokens: sysAnalysis.skillCatalogTokens,
        ...(sysAnalysis.sectionCount !== undefined ? { sectionCount: sysAnalysis.sectionCount } : {}),
        ...(sysAnalysis.sections !== undefined ? { sections: sysAnalysis.sections } : {}),
      },
      dynamic: {
        conversationTokens: 10_000,
        summaryTokens: 0,
        summaryCount: 0,
        injectedByCategory: [
          { category: 'agent-instructions', count: 2, tokens: 1_300, details: [...inst1.items, ...inst2.items] },
          { category: 'skill-catalog', count: 1, tokens: 900, details: catalog.items },
          { category: 'runtime-snapshot', count: 1, tokens: 800, details: snap.items },
        ],
      },
    }))
    expectConservation(result)

    // Tool groups carry complete sanitized tool lists whose tokens sum strictly to each group.
    for (const group of result.breakdown.fixed.tools.groups) {
      expect(group.tools?.length).toBe(group.count)
      expect(group.tools?.reduce((s, item) => s + (item.tokens ?? 0), 0)).toBe(group.tokens)
    }

    // System sections sum strictly to systemPromptTokens and contain only names.
    const sections = result.breakdown.fixed.system.sections ?? []
    expect(sections.map(s => s.label).sort()).toEqual(['core-rules', 'skill-catalog'])
    expect(sections.reduce((s, item) => s + (item.tokens ?? 0), 0)).toBe(result.breakdown.fixed.system.tokens)

    // Agent instructions reflect the removal cleanly (only ~/.agents/AGENTS.md remains, no fake per-file tokens).
    const instCat = result.breakdown.dynamic.injectedByCategory.find(c => c.category === 'agent-instructions')
    expect(instCat?.entries).toEqual([{ label: '~/.agents/AGENTS.md' }])

    // Skill catalog exposes skill names only (no descriptions).
    const catCat = result.breakdown.dynamic.injectedByCategory.find(c => c.category === 'skill-catalog')
    expect(catCat?.entries).toEqual([{ label: 'decision-records' }, { label: 'oyw-commit-style' }])

    // Runtime snapshot sections normalize to the category token total.
    const snapCat = result.breakdown.dynamic.injectedByCategory.find(c => c.category === 'runtime-snapshot')
    expect(snapCat?.entries?.map(e => e.label).sort()).toEqual(['time-context', 'working-directory'])
    expect(snapCat?.entries?.reduce((s, item) => s + (item.tokens ?? 0), 0)).toBe(snapCat?.tokens)

    // Privacy check: none of the secret prose strings may appear anywhere in the serialized output.
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(SECRET_PROSE)
    expect(serialized).not.toContain(SECRET_SKILL_DESC)
    expect(serialized).not.toContain(SECRET_SNAP_TEXT)
  })
})

describe('static shift detection', () => {
  it('ignores the cold-start baseline and reports later significant jumps with concrete changed items', () => {
    const small = observeHeaderTools([{ name: 'read' }])
    const large = observeHeaderTools(SAMPLE_TOOLS)
    expect(detectToolsShift(undefined, large, 1)).toBeUndefined()
    const toolShift = detectToolsShift(small, large, 5)
    expect(toolShift).toMatchObject({
      reason: 'tools-changed',
      seq: 5,
      deltaTokens: large.tokens - small.tokens,
      toolCountDelta: SAMPLE_TOOLS.length - 1,
    })
    expect(toolShift?.items?.length).toBe(SAMPLE_TOOLS.length - 1)
    expect(toolShift?.items?.every(item => item.action === 'add' && (item.deltaTokens ?? 0) > 0)).toBe(true)
    expect(toolShift?.items?.map(item => item.label)).toContain('mcp__github__list_issues')

    // Removing a tool records `remove` with a negative delta.
    const removed = detectToolsShift(
      observeHeaderTools([{ name: 'read' }, { name: 'legacy_tool', description: 'old' }]),
      observeHeaderTools([{ name: 'read' }]),
      6,
    )
    expect(removed?.items).toEqual([
      expect.objectContaining({ action: 'remove', label: 'legacy_tool' }),
    ])
    expect((removed?.items?.[0]?.deltaTokens ?? 0)).toBeLessThan(0)

    // Same count and a sub-threshold token delta is not a significant shift.
    const tinyDelta = detectToolsShift(
      { tokens: 1_000, count: 2 },
      { tokens: 1_200, count: 2 },
      7,
    )
    expect(tinyDelta).toBeUndefined()

    expect(detectSystemShift(undefined, 9_000, 1)).toBeUndefined()
    expect(detectSystemShift(9_000, 9_100, 3)).toBeUndefined()
    expect(detectSystemShift(9_000, 9_800, 3)).toEqual({ reason: 'system-changed', seq: 3, deltaTokens: 800 })
    expect(detectSystemShift(9_000, 0, 3)).toBeUndefined()

    // Structured system/message observation reports concrete section changes.
    const sysPrev = observeSystemShift({
      message: {
        source: {
          sections: [
            { name: 'identity', state: 'active', contentIndex: 0 },
            { name: 'legacy-guide', state: 'active', contentIndex: 1 },
          ],
        },
        content: [{ type: 'text', text: 'a'.repeat(2_000) }, { type: 'text', text: 'b'.repeat(400) }],
      },
    })
    const sysNext = observeSystemShift({
      message: {
        source: {
          sections: [
            { name: 'identity', state: 'active', contentIndex: 0 },
            { name: 'workspace-policy', state: 'active', contentIndex: 1 },
          ],
        },
        content: [{ type: 'text', text: 'a'.repeat(2_000) }, { type: 'text', text: 'c'.repeat(4_000) }],
      },
    })
    const sysShift = detectSystemShift(sysPrev, sysNext, 8)
    expect(sysShift).toMatchObject({ reason: 'system-changed', seq: 8 })
    expect(sysShift?.items).toEqual([
      expect.objectContaining({ action: 'add', label: 'workspace-policy' }),
      expect.objectContaining({ action: 'remove', label: 'legacy-guide' }),
    ])
  })

  it('reports concrete skill loads, skips cold-start catalog/instructions, and tracks mid-session updates', () => {
    const big = {
      type: 'user/message',
      data: {
        source: { kind: 'skill-invocation', name: 'oyw-commit-style' },
        content: 'x'.repeat(8_000),
      },
    }
    expect(detectInjectedSkillShift(big, 4)).toEqual({
      reason: 'skill-injected',
      seq: 4,
      deltaTokens: estimateUserMessageTokens(big.data),
      items: [{ action: 'add', label: 'oyw-commit-style', deltaTokens: estimateUserMessageTokens(big.data) }],
    })
    expect(detectInjectedSkillShift({ type: 'user/message', data: { source: { kind: 'user' }, content: 'x'.repeat(8_000) } }, 4))
      .toBeUndefined()
    expect(detectInjectedSkillShift({ type: 'user/message', data: { source: { kind: 'skill-invocation' }, content: 'tiny' } }, 4))
      .toBeUndefined()
    expect(detectInjectedSkillShift({ type: 'assistant/message', data: {} }, 4)).toBeUndefined()
    // Cold-start skill-catalog and agent-instructions are no longer misreported as `skill-injected`.
    expect(detectInjectedSkillShift({
      type: 'user/message',
      data: {
        source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'a', description: 'd'.repeat(4_000) }] },
        content: 'c'.repeat(4_000),
      },
    }, 1)).toBeUndefined()
    expect(detectInjectedSkillShift({
      type: 'user/message',
      data: {
        source: { kind: 'agent-instructions', baseline: true, changes: [{ action: 'set', path: 'AGENTS.md' }] },
        content: 'r'.repeat(4_000),
      },
    }, 2)).toBeUndefined()

    // Skill catalog: first cold-start catalog only establishes baseline; mid-session update reports added/removed skills.
    const coldCatalog = detectSkillCatalogShift(undefined, {
      type: 'user/message',
      data: {
        source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'commit-style' }, { name: 'old-skill' }] },
        content: 'catalog'.repeat(400),
      },
    }, 1)
    expect(coldCatalog.shift).toBeUndefined()
    expect(coldCatalog.next?.names.has('commit-style')).toBe(true)

    const updatedCatalog = detectSkillCatalogShift(coldCatalog.next, {
      type: 'user/message',
      data: {
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          update: true,
          entries: [{ name: 'commit-style' }, { name: 'new-skill' }],
        },
        content: 'updated catalog',
      },
    }, 6)
    expect(updatedCatalog.shift).toMatchObject({
      reason: 'skill-catalog-changed',
      seq: 6,
      items: [
        { action: 'add', label: 'new-skill' },
        { action: 'remove', label: 'old-skill' },
      ],
    })

    // Workspace instructions: first startup baseline only establishes state; subsequent batch reports changed paths.
    const coldRules = detectInstructionsShift(undefined, {
      type: 'user/message',
      data: {
        source: { kind: 'agent-instructions', baseline: true, changes: [{ action: 'set', path: 'AGENTS.md' }] },
        content: 'rules'.repeat(600),
      },
    }, 2)
    expect(coldRules.shift).toBeUndefined()

    const updatedRules = detectInstructionsShift(coldRules.next, {
      type: 'user/message',
      data: {
        source: {
          kind: 'agent-instructions',
          changes: [
            { action: 'set', path: 'packages/foo/AGENTS.md' },
            { action: 'replace', path: 'AGENTS.md' },
            { action: 'remove', path: 'old/AGENTS.md' },
          ],
        },
        content: 'delta rules',
      },
    }, 7)
    expect(updatedRules.shift).toMatchObject({
      reason: 'instructions-changed',
      seq: 7,
      items: [
        { action: 'add', label: 'packages/foo/AGENTS.md' },
        { action: 'remove', label: 'old/AGENTS.md' },
        { action: 'update', label: 'AGENTS.md' },
      ],
    })

    // Official basis scaling keeps sign and scales item deltas proportionally.
    const scaled = scaleStaticShift({
      reason: 'tools-changed',
      seq: 5,
      deltaTokens: 1_000,
      toolCountDelta: 1,
      items: [{ action: 'add', label: 'compact_context', deltaTokens: 1_000 }],
    }, 0.5)
    expect(scaled.deltaTokens).toBe(500)
    expect(scaled.items?.[0]?.deltaTokens).toBe(500)

    expect(detectCompactionShift(9, 0)).toBeUndefined()
    expect(detectCompactionShift(9, 45_000)).toEqual({ reason: 'compaction', seq: 9, deltaTokens: -45_000 })
  })

  it('keeps the latest shift and drops dynamic-injection shifts a later compaction already replaced', () => {
    const candidates = [
      { reason: 'tools-changed' as const, seq: 2, deltaTokens: 900, toolCountDelta: 3 },
      { reason: 'skill-injected' as const, seq: 6, deltaTokens: 3_000 },
      { reason: 'skill-catalog-changed' as const, seq: 7, deltaTokens: 1_200 },
      { reason: 'instructions-changed' as const, seq: 8, deltaTokens: 800 },
      { reason: 'compaction' as const, seq: 9, deltaTokens: -40_000 },
    ]
    expect(selectLastStaticShift(candidates, 9)).toEqual(candidates[4])
    expect(selectLastStaticShift(candidates.slice(0, 4), 9)).toEqual(candidates[0])
    expect(selectLastStaticShift(candidates, -1)).toEqual(candidates[4])
    expect(selectLastStaticShift([], -1)).toBeUndefined()
  })
})

describe('privacy red line', () => {
  const SECRET_SYSTEM = 'SECRET_SYSTEM_PROMPT_BODY'
  const SECRET_TOOL = 'SECRET_TOOL_SCHEMA_DESC'
  const SECRET_AGENTS = 'SECRET_AGENTS_MD_BODY'
  const SECRET_SKILL = 'SECRET_SKILL_BODY'

  const events: SessionEventLike[] = [
    {
      seq: 0,
      type: 'request/header',
      data: {
        header: {
          config: { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 8_192 },
          tools: [
            { name: 'read', description: SECRET_TOOL, parameters: { type: 'object', properties: { path: { type: 'string' } } } },
            { name: 'mcp__github__list_issues', description: SECRET_TOOL, parameters: { type: 'object' } },
          ],
        },
      },
    },
    {
      seq: 1,
      type: 'system/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'system',
          source: {
            kind: 'system-prompt',
            sections: [
              { name: 'base', state: 'active', order: 0, contentIndex: 0 },
              { name: 'skill-catalog', state: 'active', order: 1, contentIndex: 1 },
            ],
          },
          content: [
            { type: 'text', text: SECRET_SYSTEM.repeat(40) },
            { type: 'text', text: `<available_skills>${SECRET_SKILL.repeat(40)}</available_skills>` },
          ],
        },
      },
    },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] },
    },
    {
      seq: 3,
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'agent-instructions', form: 'instructions' }, content: [{ type: 'text', text: SECRET_AGENTS.repeat(40) }] },
    },
    {
      seq: 4,
      type: 'user/message',
      surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'skill-invocation', form: 'instructions' }, content: [{ type: 'text', text: SECRET_SKILL.repeat(40) }] },
    },
    {
      seq: 5,
      type: 'developer/message',
      surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { role: 'developer', content: [{ type: 'text', text: SECRET_TOOL }] } },
    },
    {
      seq: 6,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: { message: { id: 'm1', source: { kind: 'model', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 30_000, outputTokens: 200 } },
    },
  ]

  it('never leaks prompt, schema, AGENTS.md or skill bodies through facts or the composition output', () => {
    const facts = extractSessionContextFacts('sess-privacy', events)
    const serializedFacts = JSON.stringify(facts.compositionFacts)
    for (const secret of [SECRET_SYSTEM, SECRET_TOOL, SECRET_AGENTS, SECRET_SKILL]) {
      expect(serializedFacts).not.toContain(secret)
    }

    const composition = buildContextComposition({
      activeTokens: 60_000,
      heuristic: facts.compositionFacts.heuristic,
      dynamic: facts.compositionFacts.dynamic,
      system: facts.compositionFacts.system,
      toolDefs: facts.compositionFacts.toolDefs,
      lastStaticShift: facts.compositionFacts.lastStaticShift,
    })
    const serialized = JSON.stringify({ buckets: composition.buckets, breakdown: composition.breakdown })
    for (const secret of [SECRET_SYSTEM, SECRET_TOOL, SECRET_AGENTS, SECRET_SKILL]) {
      expect(serialized).not.toContain(secret)
    }
    // Sanity: the composition really did observe the sentinels' tokens.
    expect(composition.breakdown.fixed.system.skillCatalogTokens).toBeGreaterThan(0)
    expect(composition.breakdown.fixed.tools.totalCount).toBe(2)
    expect(composition.breakdown.dynamic.injectedByCategory.map(item => item.category).sort())
      .toEqual(['agent-instructions', 'developer', 'skill-invocation'])
    expectConservation(composition)
  })
})
