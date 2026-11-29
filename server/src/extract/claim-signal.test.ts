import { describe, expect, it } from 'vitest'
import { hasClaimSignal, HeuristicSearchQueryDeriver } from './claim-signal.js'

describe('search query derivation', () => {
  it('derives one deterministic fallback query', async () => {
    const deriver = new HeuristicSearchQueryDeriver()
    await expect(deriver.derive('The SEC approved the Solana ETF.')).resolves.toBe(
      'The SEC approved the Solana ETF',
    )
  })

  it('cheaply rejects ordinary chatter before routing', () => {
    expect(hasClaimSignal('Thanks everyone, see you tomorrow.')).toBe(false)
    expect(hasClaimSignal('The regulator approved the ETF.')).toBe(true)
  })
})
