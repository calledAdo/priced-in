import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { KeywordExtractor } from './keyword.js'

describe('KeywordExtractor', () => {
  it('returns the verbatim sentence containing a candidate keyword', async () => {
    const candidate: CandidateMarket = {
      marketId: 'btc',
      question: 'Will Bitcoin rise?',
      yesTokenId: 'yes',
      rules: '',
      keywords: ['bitcoin'],
    }
    const result = await new KeywordExtractor().extract('Unrelated. Bitcoin will rise strongly.', [candidate])

    expect(result).toMatchObject([
      { quote: 'Bitcoin will rise strongly.', marketId: 'btc', expectedDirection: 'up' },
    ])
  })

  it('does not turn a negated possibility into a market-moving event', async () => {
    const candidate: CandidateMarket = {
      marketId: 'fed',
      question: 'Will the Fed cut rates?',
      yesTokenId: 'yes',
      rules: '',
      keywords: ['cut rates'],
    }
    const result = await new KeywordExtractor().extract('We will not cut rates.', [candidate])
    expect(result).toEqual([])
  })
})
