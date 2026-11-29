import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { RulesExtractor } from './rules.js'

const fed: CandidateMarket = {
  marketId: 'fed-cut',
  question: 'Will the Fed cut rates in December?',
  yesTokenId: 'fed-yes',
  rules: '',
  keywords: ['Fed', 'rates'],
}

describe('RulesExtractor', () => {
  it('returns the exact matching sentence with a direction hint', async () => {
    const result = await new RulesExtractor().extract(
      'Good afternoon. The Fed is prepared to lower rates in December.',
      [fed],
    )
    expect(result).toMatchObject([
      {
        quote: 'The Fed is prepared to lower rates in December.',
        marketId: 'fed-cut',
        expectedDirection: 'up',
      },
    ])
  })

  it.each([
    'We are not considering a cut in rates.',
    'The Fed already announced last month that it would cut rates.',
    'As we said previously, the Fed may lower rates.',
  ])('does not extract negated or old news: %s', async (windowText) => {
    await expect(new RulesExtractor().extract(windowText, [fed])).resolves.toEqual([])
  })
})
