import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it, vi } from 'vitest'
import type { AiClient, AiCompletionInput } from '../ai/index.js'
import { OpenMarketRouter } from './router.js'

class FakeAiClient implements AiClient {
  constructor(private readonly value: unknown) {}
  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    return input.schema.parse(this.value)
  }
}

const candidate: CandidateMarket = {
  marketId: 'sol-etf', question: 'Will a Solana ETF be approved?', yesTokenId: 'sol-yes',
  rules: '', keywords: ['solana', 'etf'],
}

describe('OpenMarketRouter', () => {
  it('searches all queries, dedupes candidates, and keeps known assets', async () => {
    const search = vi.fn(async () => [candidate])
    const router = new OpenMarketRouter({
      aiClient: new FakeAiClient({
        isClaim: true,
        queries: ['Solana ETF', 'SEC Solana'],
        assets: [{ symbol: 'sol', direction: 'up' }],
      }),
      search,
      universe: { symbols: async () => new Set(['BTC', 'SOL']) },
    })

    await expect(router.route('The SEC approved the Solana ETF.')).resolves.toEqual({
      candidates: [candidate],
      assets: [{ symbol: 'SOL', direction: 'up' }],
    })
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('falls back to keyword routing when the AI gateway throws', async () => {
    const search = vi.fn(async () => [candidate])
    const errors: string[] = []
    const failing: AiClient = { completeJson: async () => { throw new Error('AI gateway HTTP 502') } }
    const router = new OpenMarketRouter({
      aiClient: failing,
      search,
      universe: { symbols: async () => new Set(['SOL']) },
      reportError: (error) => errors.push(error.message),
    })
    const routed = await router.route('The SEC approved the Solana ETF today.')
    expect(routed.candidates).toEqual([candidate])
    expect(search).toHaveBeenCalled()
    expect(errors.some((message) => message.includes('using keywords'))).toBe(true)
  })

  it('drops assets absent from the Hyperliquid universe', async () => {
    const router = new OpenMarketRouter({
      aiClient: new FakeAiClient({
        isClaim: true, queries: [], assets: [{ symbol: 'FOO', direction: 'down' }],
      }),
      search: async () => [],
      universe: { symbols: async () => new Set(['BTC', 'SOL']) },
    })

    await expect(router.route('FOO was banned.')).resolves.toEqual({ candidates: [], assets: [] })
  })

  it('derives a validated SOL route without an AI client', async () => {
    const router = new OpenMarketRouter({
      search: async () => [candidate],
      universe: { symbols: async () => new Set(['BTC', 'SOL']) },
    })
    const result = await router.route('The SEC approved the Solana ETF.')
    expect(router.mode).toBe('keyword')
    expect(result.candidates).toEqual([candidate])
    expect(result.assets).toEqual([{ symbol: 'SOL', direction: 'up' }])
  })

  it('caches a query result for ten minutes', async () => {
    let now = 1_000
    const search = vi.fn(async () => [candidate])
    const router = new OpenMarketRouter({
      aiClient: new FakeAiClient({ isClaim: true, queries: ['Solana ETF'], assets: [] }),
      search,
      universe: { symbols: async () => new Set(['SOL']) },
      now: () => now,
    })
    await router.route('The Solana ETF was approved.')
    now += 9 * 60_000
    await router.route('The Solana ETF was approved again.')
    expect(search).toHaveBeenCalledTimes(1)
    now += 2 * 60_000
    await router.route('The Solana ETF was approved once more.')
    expect(search).toHaveBeenCalledTimes(2)
  })
})
