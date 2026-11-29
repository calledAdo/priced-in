import type { CallCard } from '@pricedin/shared'

export interface TradeLimits {
  maxTradeUsd: number
  maxDailyStakeUsd: number
  maxDailyLossUsd: number
}

export interface TradeDayTotals {
  stakeUsd: number
  lossUsd: number
}

export interface TradePolicyInput {
  call: Pick<CallCard, 'claimSource' | 'market' | 'snapshot'>
  request: { stakeUsd: number; confirmed?: boolean }
  today: TradeDayTotals
  limits: TradeLimits
}

export type TradePolicyResult =
  | { decision: 'allow' }
  | { decision: 'needs_confirm'; detail: string }
  | { decision: 'reject'; detail: string }

export function evaluateTradePolicy(input: TradePolicyInput): TradePolicyResult {
  if (input.request.stakeUsd > input.limits.maxTradeUsd) {
    return {
      decision: 'reject',
      detail: `stake exceeds $${formatUsd(input.limits.maxTradeUsd)} trade limit`,
    }
  }
  if (input.today.stakeUsd + input.request.stakeUsd > input.limits.maxDailyStakeUsd) {
    return { decision: 'reject', detail: 'daily limit reached' }
  }
  if (input.today.lossUsd >= input.limits.maxDailyLossUsd) {
    return { decision: 'reject', detail: 'daily loss limit reached' }
  }
  if (input.call.market.resolution?.status === 'disputed' && !input.request.confirmed) {
    return { decision: 'needs_confirm', detail: 'disputed market · hold again' }
  }
  if (
    (!input.call.claimSource || input.call.claimSource.tier === 'UNCONFIRMED') &&
    !input.request.confirmed
  ) {
    return { decision: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm' }
  }
  return { decision: 'allow' }
}

function formatUsd(value: number): string {
  return Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2)
}
