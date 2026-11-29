import { PAPER_STAKE_USD, type ServerMsg } from '@pricedin/shared'
import type { CallActionRequest } from '../session/session.js'
import {
  paperPositionFromFill,
  type MidpointSource,
  type TradeExecutor,
  type TradeOrder,
} from '../trading/executor.js'
import { evaluateTradePolicy, type TradeLimits } from '../trading/policy.js'
import { CallStore } from './store.js'

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface CallLedgerOptions {
  executor: TradeExecutor
  currentYesMid: MidpointSource
  deviceToken: () => string
  limits: TradeLimits
  stakeUsd?: number
  now?: () => number
  reportError?: (error: Error) => void
}

export class CallLedger {
  readonly #stakeUsd: number
  readonly #now: () => number
  readonly #reportError: (error: Error) => void
  readonly #actionTails = new Map<string, Promise<void>>()

  constructor(
    private readonly store: CallStore,
    private readonly options: CallLedgerOptions,
  ) {
    this.#stakeUsd = options.stakeUsd ?? PAPER_STAKE_USD
    this.#now = options.now ?? Date.now
    this.#reportError = options.reportError ?? ((error) => console.error(error.message))
  }

  async act(request: CallActionRequest): Promise<CallReceipt> {
    const previous = this.#actionTails.get(request.idempotencyKey) ?? Promise.resolve()
    const result = previous.then(() => this.#act(request))
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.#actionTails.set(request.idempotencyKey, tail)
    void tail.finally(() => {
      if (this.#actionTails.get(request.idempotencyKey) === tail) {
        this.#actionTails.delete(request.idempotencyKey)
      }
    })
    return result
  }

  async #act(request: CallActionRequest): Promise<CallReceipt> {
    const duplicate = this.store.getAction(request.idempotencyKey)
    if (duplicate) return receipt(request, 'duplicate', duplicate.detail)

    const call = this.store.getCall(request.callId)
    if (!call) return receipt(request, 'rejected', 'Unknown call')
    const deviceToken = this.options.deviceToken()

    if (request.action === 'log' || request.action === 'dismiss') {
      const detail = request.action === 'log' ? 'call logged' : 'call dismissed'
      const result = this.store.recordAction({
        ...request,
        status: 'ok',
        detail,
        createdAt: this.#now(),
        deviceToken,
      })
      return receipt(request, result.inserted ? 'ok' : 'duplicate', result.action.detail)
    }
    if (request.action === 'share') {
      return receipt(request, 'rejected', 'Share action is unavailable')
    }

    const now = this.#now()
    const day = utcDay(now)
    const policy = evaluateTradePolicy({
      call,
      request: { stakeUsd: this.#stakeUsd, confirmed: request.confirmed },
      today: {
        stakeUsd: this.store.dailyPaperStakeUsd(deviceToken, day.start, day.end),
        lossUsd: this.#dailyLossUsd(deviceToken, day.start, day.end),
      },
      limits: this.options.limits,
    })
    if (policy.decision === 'needs_confirm') {
      return receipt(request, 'needs_confirm', policy.detail)
    }
    if (policy.decision === 'reject') {
      return this.#recordRejection(request, deviceToken, policy.detail, now)
    }

    const side = request.action === 'paper_yes' ? 'YES' : 'NO'
    const currentYesMid = this.options.currentYesMid(call.market.yesTokenId)
    // Never price an order off the card's snapshot: a stale limit is unsafe once orders are real.
    if (!isPrice(currentYesMid)) {
      return this.#recordRejection(request, deviceToken, 'Market price unavailable', now)
    }
    const yesPrice = currentYesMid
    const order: TradeOrder = {
      callId: call.callId,
      venue: 'polymarket',
      tokenId: call.market.yesTokenId,
      side,
      stakeUsd: this.#stakeUsd,
      limitPricePts: side === 'YES' ? yesPrice : 100 - yesPrice,
    }
    let execution: Awaited<ReturnType<TradeExecutor['execute']>>
    try {
      execution = await this.options.executor.execute(order)
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error))
      this.#reportError(new Error(`Trade execution failed: ${normalized.message}`, { cause: normalized }))
      return this.#recordRejection(request, deviceToken, 'Trade execution failed', now)
    }
    if (execution.status === 'rejected') {
      return this.#recordRejection(request, deviceToken, execution.detail, now)
    }
    if (!isPrice(execution.fillPricePts) || execution.fillPricePts === 0) {
      this.#reportError(new Error('Trade executor returned a fill without a valid price'))
      return this.#recordRejection(request, deviceToken, 'Trade execution failed', now)
    }

    const result = this.store.recordAction({
      ...request,
      status: 'ok',
      detail: execution.detail,
      position: paperPositionFromFill(order, execution.fillPricePts),
      createdAt: now,
      deviceToken,
    })
    return receipt(request, result.inserted ? 'ok' : 'duplicate', result.action.detail)
  }

  #dailyLossUsd(deviceToken: string, dayStart: number, dayEnd: number): number {
    let netPnlUsd = 0
    for (const position of this.store.listDailyPaperPositions(deviceToken, dayStart, dayEnd)) {
      const yesMid = this.options.currentYesMid(position.yesTokenId)
      if (!isPrice(yesMid)) continue
      const markPricePts = position.side === 'YES' ? yesMid : 100 - yesMid
      netPnlUsd += position.shares * (markPricePts / 100) - position.stakeUsd
    }
    return Math.max(0, -netPnlUsd)
  }

  #recordRejection(
    request: CallActionRequest,
    deviceToken: string,
    detail: string,
    createdAt: number,
  ): CallReceipt {
    const result = this.store.recordAction({
      ...request,
      status: 'rejected',
      detail,
      createdAt,
      deviceToken,
    })
    return receipt(request, result.inserted ? 'rejected' : 'duplicate', result.action.detail)
  }
}

function receipt(
  request: CallActionRequest,
  status: CallReceipt['status'],
  detail: string,
): CallReceipt {
  return {
    type: 'call.receipt',
    callId: request.callId,
    idempotencyKey: request.idempotencyKey,
    status,
    detail,
  }
}

function utcDay(now: number): { start: number; end: number } {
  const date = new Date(now)
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  return { start, end: start + 24 * 60 * 60_000 }
}

function isPrice(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 100
}
