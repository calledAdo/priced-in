import type { CandidateMarket } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { selectExtractor } from './select.js'

const candidate: CandidateMarket = {
  marketId: 'btc',
  question: 'Will Bitcoin rise?',
  yesTokenId: 'yes',
  rules: '',
  keywords: ['Bitcoin'],
}

describe('selectExtractor', () => {
  it('uses grounded rules in demo mode', async () => {
    const extractor = selectExtractor({ demo: true })
    const first = await extractor.extract('Bitcoin will rise sharply.', [candidate])
    const duplicate = await extractor.extract('BITCOIN WILL RISE SHARPLY!', [candidate])
    expect(first).toHaveLength(1)
    expect(duplicate).toHaveLength(1)
  })
})
