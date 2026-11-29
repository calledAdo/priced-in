import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { GroundingExtractor, groundExtractions, normalizeQuote } from './grounding.js'
import type { Extraction, Extractor } from './types.js'

const candidate: CandidateMarket = {
  marketId: 'fed-cut',
  question: 'Will the Fed cut rates?',
  yesTokenId: 'yes-token',
  rules: '',
  keywords: ['cut rates'],
}

const valid: Extraction = {
  quote: 'We are prepared to cut rates.',
  event: 'Fed signals a cut',
  marketId: candidate.marketId,
  expectedDirection: 'up',
  materiality: 0.8,
}

describe('groundExtractions', () => {
  it('accepts quote matches after case, whitespace, and punctuation normalization', () => {
    const result = groundExtractions(
      'Chair: WE are prepared... to cut rates!',
      [candidate],
      [valid],
      new Set(),
    )
    expect(result).toEqual([valid])
    expect(normalizeQuote('Rates—soon')).toBe('rates soon')
  })

  it.each([
    ['near-miss wording', { ...valid, quote: 'We are ready to cut rates.' }],
    ['invented qualifier', { ...valid, quote: 'We are prepared to sharply cut rates.' }],
    ['unknown market', { ...valid, marketId: 'other' }],
    ['low materiality', { ...valid, materiality: 0.59 }],
    ['non-finite materiality', { ...valid, materiality: Number.NaN }],
  ])('rejects %s', (_label, extraction) => {
    expect(
      groundExtractions('We are prepared to cut rates.', [candidate], [extraction], new Set()),
    ).toEqual([])
  })

  it('validates each delegate result while leaving session-level dedupe to the caller', async () => {
    const delegate: Extractor = { extract: async () => [valid] }
    const extractor = new GroundingExtractor(delegate)

    expect(await extractor.extract(valid.quote, [candidate])).toHaveLength(1)
    expect(await extractor.extract('WE ARE PREPARED TO CUT RATES!', [candidate])).toHaveLength(1)
  })

  it('allows two markets per quote, dedupes pairs, and caps a third market', () => {
    const candidates = ['one', 'two', 'three'].map((marketId) => ({ ...candidate, marketId }))
    const seen = new Set<string>()
    const proposals = candidates.map((market) => ({ ...valid, marketId: market.marketId }))

    expect(groundExtractions(valid.quote, candidates, proposals, seen).map((item) => item.marketId)).toEqual([
      'one',
      'two',
    ])
    expect(groundExtractions(valid.quote, candidates, proposals, seen)).toEqual([])
  })
})

describe('supervisor: overlapping re-quotes', () => {
  it('rejects a longer or shorter re-quote of an accepted statement for the same market', async () => {
    const { groundExtractions } = await import('./grounding.js')
    const window = 'Today we said we are prepared to adjust the pace of runoff if needed.'
    const candidates = [{ marketId: 'm1', question: 'Q', yesTokenId: 't', rules: '', keywords: [] }]
    const seen = new Set<string>()
    const base = { event: 'e', marketId: 'm1', expectedDirection: 'up' as const, materiality: 0.9 }
    expect(groundExtractions(window, candidates, [{ ...base, quote: 'prepared to adjust the pace of runoff' }], seen)).toHaveLength(1)
    expect(groundExtractions(window, candidates, [{ ...base, quote: 'we are prepared to adjust the pace of runoff if needed' }], seen)).toHaveLength(0)
    expect(groundExtractions(window, candidates, [{ ...base, quote: 'adjust the pace' }], seen)).toHaveLength(0)
  })
})
