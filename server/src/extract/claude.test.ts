import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it, vi } from 'vitest'
import type { AiClient, AiCompletionInput } from '../ai/index.js'
import { buildSystemPrompt, LlmExtractor } from './claude.js'
import type { Extractor } from './types.js'

const candidate: CandidateMarket = {
  marketId: 'fed-cut',
  question: 'Will the Fed cut rates?',
  yesTokenId: 'yes',
  rules: 'Resolves YES if the target rate is cut.',
  keywords: ['Fed'],
}

class FakeAiClient implements AiClient {
  constructor(private readonly complete: () => Promise<unknown>) {}

  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    const result = await this.complete()
    return result === null ? null : input.schema.parse(result)
  }
}

const response = {
  events: [{
    quote: 'The Fed will cut rates.',
    event: 'Fed commits to a cut',
    marketId: 'fed-cut',
    expectedDirection: 'up' as const,
    materiality: 0.9,
    impact: 0.4,
    relation: 'direct' as const,
    reason: 'Direct commitment.',
  }],
  assets: [],
}

describe('LlmExtractor', () => {
  it('maps validated output and forces direct impact to one', async () => {
    const result = await new LlmExtractor(new FakeAiClient(async () => response)).extract(
      'The Fed will cut rates.',
      [candidate],
    )
    expect(result).toEqual([{
      quote: 'The Fed will cut rates.',
      event: 'Fed commits to a cut',
      marketId: 'fed-cut',
      expectedDirection: 'up',
      materiality: 0.9,
      impact: 1,
      relation: 'direct',
      reason: 'Direct commitment.',
    }])
  })

  it('normalizes signs and drops weak or closed-set violations', async () => {
    const second = { ...candidate, marketId: 'march-cut', yesTokenId: 'march-yes' }
    const weak = { ...candidate, marketId: 'yield', yesTokenId: 'yield-yes' }
    const extractor = new LlmExtractor(new FakeAiClient(async () => ({
      events: [
        { ...response.events[0], impact: -0.2 },
        {
          ...response.events[0], marketId: second.marketId, expectedDirection: 'down',
          impact: 0.8, relation: 'second_order', reason: 'Later cut odds fall '.repeat(8),
        },
        {
          ...response.events[0], marketId: weak.marketId, impact: 0.29,
          relation: 'second_order', reason: 'Too weak',
        },
        { ...response.events[0], marketId: 'invented', reason: 'Unknown market' },
      ],
      assets: [{ symbol: 'btc', impact: 0.4 }, { symbol: 'UNKNOWN', impact: -0.7 }],
    })), {
      universe: { symbols: async () => new Set(['BTC']) },
    })

    const result = await extractor.extract('The Fed will cut rates.', [candidate, second, weak])

    expect(result).toHaveLength(2)
    expect(result[0]).toMatchObject({ marketId: 'fed-cut', impact: 1, assets: [{ symbol: 'BTC', impact: 0.4 }] })
    expect(result[1]).toMatchObject({ marketId: 'march-cut', impact: -0.8 })
    expect(result[1]?.reason).toHaveLength(100)
  })

  it('returns no events when the model declines', async () => {
    await expect(
      new LlmExtractor(new FakeAiClient(async () => null)).extract('text', [candidate]),
    ).resolves.toEqual([])
  })

  it('answers concurrent calls instead of silently returning nothing', async () => {
    const extractor = new LlmExtractor(new FakeAiClient(async () => response))
    const [first, second] = await Promise.all([
      extractor.extract('The Fed will cut rates.', [candidate]),
      extractor.extract('The Fed will cut rates.', [candidate]),
    ])
    expect(first).toHaveLength(1)
    expect(second).toHaveLength(1)
  })

  it('reports and falls back to rules when the model answer never validates', async () => {
    const report = vi.fn()
    const fallback: Extractor = { extract: vi.fn(async () => []) }
    const extractor = new LlmExtractor(new FakeAiClient(async () => null), { fallback, report })
    await extractor.extract('The Fed will cut rates.', [candidate])
    expect(report).toHaveBeenCalledWith(expect.stringContaining('no valid JSON'))
    expect(fallback.extract).toHaveBeenCalled()
  })

  it('names every required field, including materiality, in the prompt', () => {
    const prompt = buildSystemPrompt([candidate])
    for (const field of ['marketId', 'quote', 'event', 'expectedDirection', 'materiality', 'impact', 'relation', 'reason', 'assets']) {
      expect(prompt).toContain(field)
    }
  })

  it('falls back after an error', async () => {
    const fallback: Extractor = { extract: vi.fn(async () => [{
      quote: 'The Fed will cut rates.', event: 'fallback', marketId: 'fed-cut',
      expectedDirection: 'up' as const, materiality: 0.8,
    }]) }
    const extractor = new LlmExtractor(
      new FakeAiClient(async () => { throw new Error('offline') }),
      { fallback, report: vi.fn() },
    )
    await expect(extractor.extract('The Fed will cut rates.', [candidate])).resolves.toHaveLength(1)
  })

  it('places stable instructions and candidates in the system prompt', () => {
    const prompt = buildSystemPrompt([candidate])
    expect(prompt).toContain('ONLY use marketIds')
    expect(prompt).toContain('character-for-character')
    expect(prompt).toContain('fed-cut')
  })
})
