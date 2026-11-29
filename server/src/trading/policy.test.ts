import type { CallCard, ClaimSource, MarketResolution } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { evaluateTradePolicy, type TradePolicyInput } from './policy.js'

const attributed: ClaimSource = {
  tier: 'ATTRIBUTED',
  kind: 'telegram_channel',
  label: '@source',
  checkedAt: 1,
}
const official: ClaimSource = {
  tier: 'OFFICIAL',
  kind: 'fed_feed',
  label: 'federalreserve.gov',
  checkedAt: 1,
}
const disputed: MarketResolution = {
  decidedBy: 'official source',
  rule: 'The official source decides.',
  status: 'disputed',
}
const call: TradePolicyInput['call'] = {
  claimSource: attributed,
  market: { marketId: 'market', question: 'Question?', yesTokenId: 'yes' },
  snapshot: {
    verdict: 'UNPRICED',
    priceAtQuote: 40,
    priceNow: 41,
    movePts: 1,
    noisePts: 1,
    z: 1,
    spreadPts: 1,
    final: false,
  },
}

function input(overrides: Partial<TradePolicyInput> = {}): TradePolicyInput {
  return {
    call,
    request: { stakeUsd: 20 },
    today: { stakeUsd: 0, lossUsd: 0 },
    limits: { maxTradeUsd: 20, maxDailyStakeUsd: 100, maxDailyLossUsd: 50 },
    ...overrides,
  }
}

describe('evaluateTradePolicy', () => {
  it.each([
    {
      name: 'per-trade cap',
      value: input({ request: { stakeUsd: 20.01, confirmed: true } }),
      expected: { decision: 'reject', detail: 'stake exceeds $20 trade limit' },
    },
    {
      name: 'daily stake cap',
      value: input({ request: { stakeUsd: 20, confirmed: true }, today: { stakeUsd: 81, lossUsd: 0 } }),
      expected: { decision: 'reject', detail: 'daily limit reached' },
    },
    {
      name: 'daily loss cap',
      value: input({ request: { stakeUsd: 20, confirmed: true }, today: { stakeUsd: 0, lossUsd: 50 } }),
      expected: { decision: 'reject', detail: 'daily loss limit reached' },
    },
    {
      name: 'disputed market',
      value: input({ call: { ...call, market: { ...call.market, resolution: disputed } } }),
      expected: { decision: 'needs_confirm', detail: 'disputed market · hold again' },
    },
    {
      name: 'missing source',
      value: input({ call: { ...call, claimSource: undefined } }),
      expected: { decision: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm' },
    },
    {
      name: 'unconfirmed source',
      value: input({
        call: {
          ...call,
          claimSource: { tier: 'UNCONFIRMED', kind: 'none', label: 'unconfirmed', checkedAt: 1 },
        },
      }),
      expected: { decision: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm' },
    },
    {
      name: 'attributed source',
      value: input(),
      expected: { decision: 'allow' },
    },
    {
      name: 'official source',
      value: input({ call: { ...call, claimSource: official } }),
      expected: { decision: 'allow' },
    },
  ])('$name', ({ value, expected }) => {
    expect(evaluateTradePolicy(value)).toEqual(expected)
  })

  it('confirmation bypasses disputed and source checks only', () => {
    const riskyCall: Pick<CallCard, 'claimSource' | 'market' | 'snapshot'> = {
      ...call,
      claimSource: undefined,
      market: { ...call.market, resolution: disputed },
    }
    expect(evaluateTradePolicy(input({ call: riskyCall, request: { stakeUsd: 20, confirmed: true } }))).toEqual({
      decision: 'allow',
    })
    expect(
      evaluateTradePolicy(input({
        call: riskyCall,
        request: { stakeUsd: 21, confirmed: true },
      })),
    ).toMatchObject({ decision: 'reject' })
  })

  it('applies rules in the specified order', () => {
    const allRisks = input({
      call: { ...call, claimSource: undefined, market: { ...call.market, resolution: disputed } },
      request: { stakeUsd: 21 },
      today: { stakeUsd: 100, lossUsd: 50 },
    })
    expect(evaluateTradePolicy(allRisks)).toEqual({
      decision: 'reject',
      detail: 'stake exceeds $20 trade limit',
    })
  })
})
