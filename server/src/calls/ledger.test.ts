import type { CallCard } from '@pricedin/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PaperExecutor } from '../trading/executor.js'
import { CallLedger } from './ledger.js'
import { CallStore } from './store.js'

const NOW = 1_700_000_001_000
const call: CallCard = {
  callId: 'call-1',
  sessionId: 'session-1',
  saidAt: 1_700_000_000_000,
  quote: 'Bitcoin will rise.',
  event: 'Bitcoin rises',
  expectedDirection: 'up',
  market: { marketId: 'market-1', question: 'Will Bitcoin rise?', yesTokenId: 'yes-token' },
  windowEndsAt: 1_700_000_060_000,
  snapshot: {
    verdict: 'UNPRICED',
    priceAtQuote: 41,
    priceNow: 41,
    movePts: 0,
    noisePts: 0.5,
    z: 0,
    spreadPts: 1,
    final: false,
  },
  claimSource: {
    tier: 'ATTRIBUTED',
    kind: 'telegram_channel',
    label: '@source',
    checkedAt: NOW,
  },
}

describe('CallLedger', () => {
  let store: CallStore
  let mid: number | undefined

  const ledger = (limits = { maxTradeUsd: 20, maxDailyStakeUsd: 100, maxDailyLossUsd: 50 }) =>
    new CallLedger(store, {
      executor: new PaperExecutor(() => mid),
      currentYesMid: () => mid,
      deviceToken: () => 'device-1',
      limits,
      now: () => NOW,
    })

  beforeEach(() => {
    store = new CallStore(':memory:')
    store.saveCall(call)
    mid = 41
  })

  afterEach(() => store.close())

  it('creates a fixed-stake YES paper position at the current midpoint', async () => {
    const result = await ledger().act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'action-key-1',
    })

    expect(result).toEqual({
      type: 'call.receipt',
      callId: call.callId,
      idempotencyKey: 'action-key-1',
      status: 'ok',
      detail: 'paper YES $20 @ 41.0',
    })
    expect(store.paperPositionCount()).toBe(1)
  })

  it('returns the original detail and creates no second position for a duplicate key', async () => {
    await ledger().act({ callId: call.callId, action: 'paper_no', idempotencyKey: 'action-key-2' })
    const duplicate = await ledger().act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'action-key-2',
    })

    expect(duplicate.status).toBe('duplicate')
    expect(duplicate.detail).toBe('paper NO $20 @ 59.0')
    expect(store.paperPositionCount()).toBe(1)
  })

  it('serializes concurrent retries with the same key', async () => {
    const service = ledger()
    const action = { callId: call.callId, action: 'paper_yes' as const, idempotencyKey: 'race-key-1' }
    const [first, second] = await Promise.all([service.act(action), service.act(action)])

    expect([first.status, second.status].sort()).toEqual(['duplicate', 'ok'])
    expect(store.paperPositionCount()).toBe(1)
  })

  it('does not store needs_confirm and fills a confirmed retry with a new key', async () => {
    const unconfirmedCall = { ...call, callId: 'call-unconfirmed', claimSource: undefined }
    store.saveCall(unconfirmedCall)
    const service = ledger()

    const first = await service.act({
      callId: unconfirmedCall.callId,
      action: 'paper_yes',
      idempotencyKey: 'confirm-key-1',
    })
    expect(first).toMatchObject({
      status: 'needs_confirm',
      detail: 'unconfirmed claim · hold again to confirm',
    })
    expect(store.getAction('confirm-key-1')).toBeUndefined()

    const confirmed = await service.act({
      callId: unconfirmedCall.callId,
      action: 'paper_yes',
      idempotencyKey: 'confirm-key-2',
      confirmed: true,
    })
    expect(confirmed.status).toBe('ok')
    expect(store.paperPositionCount()).toBe(1)
  })

  it('enforces per-trade and cumulative daily stake caps', async () => {
    const perTrade = await ledger({ maxTradeUsd: 19, maxDailyStakeUsd: 100, maxDailyLossUsd: 50 }).act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'cap-key-1',
      confirmed: true,
    })
    expect(perTrade).toMatchObject({ status: 'rejected', detail: 'stake exceeds $19 trade limit' })

    const capped = ledger({ maxTradeUsd: 20, maxDailyStakeUsd: 20, maxDailyLossUsd: 50 })
    await capped.act({ callId: call.callId, action: 'paper_yes', idempotencyKey: 'cap-key-2' })
    const daily = await capped.act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'cap-key-3',
    })
    expect(daily).toMatchObject({ status: 'rejected', detail: 'daily limit reached' })
  })

  it('enforces the marked daily loss cap and ignores unavailable marks', async () => {
    const service = ledger({ maxTradeUsd: 20, maxDailyStakeUsd: 100, maxDailyLossUsd: 5 })
    await service.act({ callId: call.callId, action: 'paper_yes', idempotencyKey: 'loss-key-1' })
    mid = 20
    const rejected = await service.act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'loss-key-2',
    })
    expect(rejected).toMatchObject({ status: 'rejected', detail: 'daily loss limit reached' })

    mid = undefined
    const unavailable = await service.act({
      callId: call.callId,
      action: 'paper_yes',
      idempotencyKey: 'loss-key-3',
    })
    expect(unavailable).toMatchObject({ status: 'rejected', detail: 'Market price unavailable' })
  })

  it('rejects instead of pricing an order off the stale card snapshot when the live mid is gone', async () => {
    mid = undefined
    const result = await ledger().act({ callId: call.callId, action: 'paper_yes', idempotencyKey: 'no-mid-key' })
    expect(result.status).toBe('rejected')
    expect(result.detail).toBe('Market price unavailable')
    expect(store.paperPositionCount()).toBe(0)
  })

  it('rejects unknown calls without throwing', async () => {
    await expect(
      ledger().act({ callId: 'missing', action: 'log', idempotencyKey: 'action-key-3' }),
    ).resolves.toMatchObject({ status: 'rejected', detail: 'Unknown call' })
  })
})
