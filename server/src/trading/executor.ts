import type { PaperPositionInput } from '../calls/store.js'

export interface TradeOrder {
  callId: string
  venue: 'polymarket'
  tokenId: string
  side: 'YES' | 'NO'
  stakeUsd: number
  limitPricePts: number
}

export interface TradeExecution {
  status: 'filled' | 'rejected'
  detail: string
  fillPricePts?: number
}

export interface TradeExecutor {
  execute(order: TradeOrder): Promise<TradeExecution>
}

export type MidpointSource = (yesTokenId: string) => number | undefined

export class PaperExecutor implements TradeExecutor {
  constructor(private readonly currentYesMid: MidpointSource) {}

  async execute(order: TradeOrder): Promise<TradeExecution> {
    const yesMid = this.currentYesMid(order.tokenId)
    if (!isPrice(yesMid)) {
      return { status: 'rejected', detail: 'Market price unavailable' }
    }
    const fillPricePts = order.side === 'YES' ? yesMid : 100 - yesMid
    if (fillPricePts <= 0) {
      return { status: 'rejected', detail: `${order.side} price unavailable` }
    }
    return {
      status: 'filled',
      detail: `paper ${order.side} $${formatUsd(order.stakeUsd)} @ ${fillPricePts.toFixed(1)}`,
      fillPricePts,
    }
  }
}

export class LiveExecutorStub implements TradeExecutor {
  async execute(_order: TradeOrder): Promise<TradeExecution> {
    return { status: 'rejected', detail: 'live trading not enabled in this build' }
  }
}

export function paperPositionFromFill(
  order: Pick<TradeOrder, 'side' | 'stakeUsd'>,
  fillPricePts: number,
): PaperPositionInput {
  if (!isPrice(fillPricePts) || fillPricePts === 0) {
    throw new Error('Paper fill price must be above zero')
  }
  return {
    side: order.side,
    stakeUsd: order.stakeUsd,
    entryPricePts: fillPricePts,
    shares: order.stakeUsd / (fillPricePts / 100),
  }
}

function isPrice(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100
}

function formatUsd(value: number): string {
  return Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2)
}
