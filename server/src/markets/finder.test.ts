import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it, vi } from 'vitest'
import type { AiClient, AiCompletionInput } from '../ai/index.js'
import { keywordFallbackQueries, MarketFinder } from './finder.js'
import type { MarketSearchCandidate } from './polymarket.js'

class ScriptedAiClient implements AiClient {
  readonly calls: AiCompletionInput<unknown>[] = []

  constructor(private readonly script: readonly (unknown | Error | (() => Promise<unknown>))[]) {}

  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    this.calls.push(input as AiCompletionInput<unknown>)
    const next = this.script[this.calls.length - 1]
    if (next instanceof Error) throw next
    const value = typeof next === 'function' ? await next() : next
    return value === null || value === undefined ? null : input.schema.parse(value)
  }
}

function candidate(
  marketId: string,
  question = `Will ${marketId} happen?`,
  eventTitle = marketId,
): MarketSearchCandidate {
  return {
    marketId,
    eventTitle,
    question,
    yesTokenId: `${marketId}-yes`,
    rules: `${marketId} resolves from official reporting.`,
    keywords: marketId.split('-'),
  }
}

function plan(queries: string[]) {
  return {
    isClaim: true,
    subject: ['subject'],
    event: 'event',
    affectedOutcomes: ['outcome'],
    queries,
    assets: [],
  }
}

const universe = { symbols: async () => new Set(['BTC', 'ETH', 'SOL']) }

describe('MarketFinder', () => {
  it('finds a renamed market even when the literal search finds nothing', async () => {
    const bigGame = candidate(
      'stage-headliner',
      'Will Drake headline the Pyramid Stage in 2027?',
      '2027 Pyramid Stage headliner',
    )
    const ai = new ScriptedAiClient([
      plan(['Drake Glastonbury', 'Drake Pyramid Stage']),
      { queries: [] },
      { ranked: [{ marketId: bigGame.marketId, relation: 'direct', direction: 'up', why: 'Same performer event' }] },
    ])
    const search = vi.fn(async (query: string) => query.includes('Pyramid') ? [bigGame] : [])
    const finder = new MarketFinder({
      rank: true, aiClient: ai, search, universe })

    const result = await finder.find(
      'Drake will headline Glastonbury in 2027',
      { deadlineMs: 1_000 },
    )

    expect(result.candidates).toEqual([expect.objectContaining({ marketId: bigGame.marketId })])
    expect(result.candidates[0]).not.toHaveProperty('eventTitle')
    expect(search).toHaveBeenCalledWith('Drake Glastonbury', 8, expect.any(AbortSignal))
    expect(search).toHaveBeenCalledWith('Drake Pyramid Stage', 8, expect.any(AbortSignal))
    expect(ai.calls[0]?.system).toContain('Fed decision December')
    expect(ai.calls[0]?.system).toContain('rate cut by March')
    expect(ai.calls[0]?.system).toContain('10 year yield')
    expect(ai.calls[0]?.system).toContain('S&P 500 above')
  })

  it('runs one refinement round after an empty search and recovers a market', async () => {
    const recovered = candidate('recovered', 'Will Solana receive spot ETF approval?', 'Solana ETF')
    const ai = new ScriptedAiClient([
      plan(['Solana fund approval']),
      { queries: ['spot Solana ETF by'] },
      { ranked: [{ marketId: 'recovered', relation: 'direct', direction: 'up', why: 'Same approval' }] },
    ])
    const finder = new MarketFinder({
      rank: true,
      aiClient: ai,
      search: async (query) => query === 'spot Solana ETF by' ? [recovered] : [],
      universe,
    })

    const result = await finder.find('The SEC approved the spot Solana ETF', { deadlineMs: 6_000 })

    expect(result.trace.rounds).toHaveLength(2)
    expect(result.trace.rounds[1]?.queries).toEqual(['spot Solana ETF by'])
    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['recovered'])
  })

  it('does not refine when the first round has enough on-topic candidates', async () => {
    const markets = ['sol-one', 'sol-two', 'sol-three'].map((id) =>
      candidate(id, `Will the Solana ETF ${id}?`, 'Solana ETF approvals'))
    const ai = new ScriptedAiClient([
      plan(['Solana ETF approved']),
      { ranked: markets.map(({ marketId }) => ({ marketId, relation: 'direct', direction: 'up', why: 'On topic' })) },
    ])
    const finder = new MarketFinder({
      rank: true, aiClient: ai, search: async () => markets, universe })

    const result = await finder.find('The SEC approved the Solana ETF', { deadlineMs: 1_000 })

    expect(result.trace.rounds).toHaveLength(1)
    expect(ai.calls).toHaveLength(2)
  })

  it('drops unknown ranked ids and places direct markets before related markets', async () => {
    const direct = candidate('direct', 'Will the SEC approve a Solana ETF?', 'Solana ETF')
    const related = candidate('related', 'Will SOL trade above $300?', 'Solana price')
    const other = candidate('other', 'Will Solana volume rise?', 'Solana volume')
    const ai = new ScriptedAiClient([
      plan(['Solana ETF approved']),
      { ranked: [
        { marketId: 'related', relation: 'related', direction: 'up', why: 'Price implication' },
        { marketId: 'unknown', relation: 'direct', direction: 'up', why: 'Invented' },
        { marketId: 'direct', relation: 'direct', direction: 'up', why: 'Exact event' },
      ] },
    ])
    const finder = new MarketFinder({
      rank: true, aiClient: ai, search: async () => [direct, related, other], universe })

    const result = await finder.find('The SEC approved the Solana ETF', { deadlineMs: 1_000 })

    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['direct', 'related'])
  })

  it('keeps search order when ranking fails', async () => {
    const markets = ['first', 'second', 'third'].map((id) => candidate(id, `Will Solana ${id}?`, 'Solana'))
    const ai = new ScriptedAiClient([plan(['Solana network event']), new Error('rank unavailable')])
    const finder = new MarketFinder({
      rank: true,
      aiClient: ai,
      search: async () => markets,
      universe,
      reportError: () => undefined,
    })

    const result = await finder.find('Solana announced a network event', { deadlineMs: 1_000 })

    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['first', 'second', 'third'])
    expect(result.trace.fallbacks).toContain('rank')
  })

  it('returns fast partial search results by the overall deadline', async () => {
    const fast = candidate('fast', 'Will the SEC approve the Solana ETF?', 'Solana ETF')
    const ai = new ScriptedAiClient([plan(['fast Solana ETF', 'slow Solana ETF'])])
    const finder = new MarketFinder({
      rank: true,
      aiClient: ai,
      search: async (query) => query.startsWith('fast')
        ? [fast]
        : new Promise<MarketSearchCandidate[]>(() => undefined),
      universe,
      reportError: () => undefined,
    })
    const startedAt = performance.now()

    const result = await finder.find('The SEC approved the Solana ETF', { deadlineMs: 50 })

    expect(performance.now() - startedAt).toBeLessThan(250)
    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['fast'])
    expect(result.trace.fallbacks).toContain('deadline')
  })

  it('returns search results when a ranking call exceeds the deadline', async () => {
    const markets = ['one', 'two', 'three'].map((id) =>
      candidate(id, `Will the Solana ETF outcome ${id}?`, 'Solana ETF'))
    const ai = new ScriptedAiClient([
      plan(['Solana ETF outcome']),
      () => new Promise<unknown>(() => undefined),
    ])
    const finder = new MarketFinder({
      rank: true,
      aiClient: ai,
      search: async () => markets,
      universe,
      reportError: () => undefined,
    })

    const result = await finder.find('The SEC approved the Solana ETF', { deadlineMs: 50 })

    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['one', 'two', 'three'])
    expect(result.trace.fallbacks).toEqual(expect.arrayContaining(['rank', 'deadline']))
  })

  it('uses several short keyword queries when no AI client is configured', async () => {
    const sol = candidate('sol', 'Will a Solana ETF be approved?', 'Solana ETF')
    const search = vi.fn(async (_query: string) => [sol])
    const finder = new MarketFinder({
      rank: true, search, universe })

    const result = await finder.find('The SEC approved the Solana ETF today', { deadlineMs: 1_000 })

    const queries = search.mock.calls.map(([query]) => query)
    expect(queries.length).toBeGreaterThan(1)
    expect(queries.every((query) => query.split(' ').length <= 3)).toBe(true)
    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['sol'])
    expect(result.assets).toEqual([{ symbol: 'SOL', direction: 'up' }])
  })

  it('skips refinement when results exist but refine plus rank would not fit, so ranking still runs', async () => {
    const calls: string[] = []
    const ai: AiClient = {
      completeJson: async (input) => {
        calls.push(input.system.slice(0, 12))
        if (input.system.startsWith('Rank')) {
          return input.schema.parse({ ranked: [{ marketId: 'a', relation: 'direct', direction: 'up', why: 'direct' }] })
        }
        return input.schema.parse({
          isClaim: true, subject: ['x'], event: 'x', affectedOutcomes: ['x'],
          queries: ['alpha query'], assets: [],
        })
      },
    }
    const finder = new MarketFinder({
      rank: true,
      aiClient: ai,
      search: async () => [{ marketId: 'a', question: 'Will A happen?', yesTokenId: 'a-yes', rules: '', keywords: [] }],
      universe: { symbols: async () => new Set<string>() },
    })
    const result = await finder.find('A claim that finds one weak market', { deadlineMs: 6_000 })
    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['a'])
    expect(calls.some((name) => name.startsWith('Rank'))).toBe(true)
    expect(calls.some((name) => name.startsWith('Generate up'))).toBe(false)
  })

  it('by default skips the AI rank call and interleaves results across queries', async () => {
    const calls: string[] = []
    const ai: AiClient = {
      completeJson: async (input) => {
        calls.push(input.system.slice(0, 12))
        return input.schema.parse({
          isClaim: true, subject: ['x'], event: 'x', affectedOutcomes: ['x'],
          queries: ['first query', 'second query'], assets: [],
        })
      },
    }
    const market = (id: string): CandidateMarket => ({ marketId: id, question: `Will ${id}?`, yesTokenId: `${id}-yes`, rules: '', keywords: [] })
    const finder = new MarketFinder({
      aiClient: ai,
      search: async (query) => (query === 'first query' ? [market('a1'), market('a2')] : [market('b1')]),
      universe: { symbols: async () => new Set<string>() },
    })
    const result = await finder.find('A claim about two things', { deadlineMs: 6_000 })
    expect(result.candidates.map(({ marketId }) => marketId)).toEqual(['a1', 'b1', 'a2'])
    expect(calls.some((name) => name.startsWith('Rank'))).toBe(false)
  })

  it('splits a long keyword string into short fallback queries', () => {
    expect(keywordFallbackQueries('Powell the Fed cut rates December')).toContain('Powell December')
    expect(keywordFallbackQueries('Powell the Fed cut rates December')).toContain('rates December')
    expect(keywordFallbackQueries('Solana ETF')).toEqual(['Solana ETF'])
  })
})
