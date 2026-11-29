import type { CallCard } from '@pricedin/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseGammaMarketSnapshot,
  RescoreScheduler,
  scoreCall,
  type MarketSnapshot,
  type MarketStatusProvider,
  type RescoreClock,
} from './rescore.js'
import { CallStore } from './store.js'

const START = 1_700_000_000_000

class FakeClock implements RescoreClock {
  #now = START
  #nextId = 1
  readonly #timers = new Map<number, { callback: () => void; dueAt: number }>()

  now(): number {
    return this.#now
  }

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const id = this.#nextId++
    this.#timers.set(id, { callback, dueAt: this.#now + delayMs })
    return id as unknown as ReturnType<typeof setTimeout>
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.#timers.delete(handle as unknown as number)
  }

  advance(ms: number): void {
    const target = this.#now + ms
    while (true) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort((left, right) => left[1].dueAt - right[1].dueAt)[0]
      if (!due) break
      this.#timers.delete(due[0])
      this.#now = due[1].dueAt
      due[1].callback()
    }
    this.#now = target
  }
}

class FakeMarketStatus implements MarketStatusProvider {
  readonly getMarket = vi.fn(async (): Promise<MarketSnapshot> => ({
    closed: false,
    yesPricePts: 57,
  }))
}

const call: CallCard = {
  callId: 'call-1',
  sessionId: 'session-1',
  saidAt: START,
  quote: 'Rates will fall.',
  event: 'Rate cut expected',
  expectedDirection: 'up',
  market: { marketId: 'market-1', question: 'Will rates be cut?', yesTokenId: 'yes-1' },
  windowEndsAt: START + 60_000,
  snapshot: {
    verdict: 'PRICED_IN',
    priceAtQuote: 50,
    priceNow: 53,
    movePts: 3,
    noisePts: 1,
    z: 3,
    spreadPts: 1,
    final: true,
  },
}

describe('scoreCall', () => {
  const base = {
    expectedDirection: 'up' as const,
    priceAtQuote: 50,
    priceNow: 54,
    noisePts: 1,
    finalVerdict: 'UNPRICED' as const,
  }

  it('applies called, missed, disciplined, and wrong outcomes', () => {
    expect(scoreCall({ ...base, acted: true, skipped: false })).toMatchObject({
      status: 'calledIt',
      points: 3,
    })
    expect(scoreCall({ ...base, acted: false, skipped: false })).toMatchObject({
      status: 'missed',
      points: 0,
    })
    expect(
      scoreCall({ ...base, acted: false, skipped: true, finalVerdict: 'PRICED_IN' }),
    ).toMatchObject({ status: 'disciplined', points: 1 })
    expect(scoreCall({ ...base, priceNow: 49, acted: true, skipped: false })).toMatchObject({
      status: 'wrong',
      points: -2,
    })
  })

  it('uses twice the observed noise when that exceeds the two-point floor', () => {
    expect(
      scoreCall({ ...base, priceNow: 55, noisePts: 3, acted: true, skipped: false }).status,
    ).toBe('missed')
    expect(
      scoreCall({ ...base, priceNow: 56, noisePts: 3, acted: true, skipped: false }).status,
    ).toBe('calledIt')
  })
})

describe('Gamma market parsing', () => {
  it('finds YES regardless of outcome order and accepts JSON-encoded arrays', () => {
    expect(
      parseGammaMarketSnapshot({
        closed: true,
        outcomes: '["No", "Yes"]',
        outcomePrices: '["0", "1"]',
      }),
    ).toEqual({ closed: true, yesPricePts: 100 })
  })

  it('includes resolution provenance from the same Gamma response', () => {
    expect(
      parseGammaMarketSnapshot({
        id: 'market-1',
        slug: 'will-rates-be-cut',
        description: 'The resolution source for this market is the FOMC statement.',
        umaResolutionStatus: 'disputed',
        closed: false,
        outcomes: ['Yes', 'No'],
        outcomePrices: ['0.57', '0.43'],
      }),
    ).toMatchObject({
      resolution: {
        decidedBy: 'FOMC decision (federalreserve.gov)',
        status: 'disputed',
        url: 'https://polymarket.com/market/will-rates-be-cut',
      },
    })
  })
})

describe('RescoreScheduler', () => {
  let store: CallStore | undefined

  afterEach(() => store?.close())

  it('loads persisted jobs after restart and scores the one-hour result', async () => {
    store = new CallStore(':memory:')
    store.saveCall(call)
    store.createPairCode({ code: '123456', deviceToken: 'device-123', expiresAt: START + 60_000 })
    store.consumePairCode('123456', { chatId: 'chat-1', label: 'Test group' }, START)
    store.recordAction({
      callId: call.callId,
      idempotencyKey: 'paper-action-1',
      action: 'paper_yes',
      status: 'ok',
      detail: 'paper YES $20 @ 50.0',
      createdAt: START,
    })
    store.saveTelegramStance(
      {
        callId: call.callId,
        chatId: 'chat-1',
        userId: '7',
        displayName: '@alex',
        stance: 'skip',
      },
      START,
    )

    const clock = new FakeClock()
    const market = new FakeMarketStatus()
    const beforeRestart = new RescoreScheduler({ store, clock, marketStatus: market })
    beforeRestart.schedule(call)

    const results = vi.fn()
    const afterRestart = new RescoreScheduler({
      store,
      clock,
      marketStatus: market,
      onResult: results,
    })
    afterRestart.start()

    clock.advance(5 * 60_000)
    await flushPromises()
    expect(store.latestRescoreResult(call.callId)?.kind).toBe('five_min')

    clock.advance(55 * 60_000)
    await flushPromises()
    clock.advance(0)
    await flushPromises()

    expect(results).toHaveBeenCalledOnce()
    const board = store.listLeaderboard('chat-1')
    expect(board).toEqual([
      { displayName: 'You', points: 3, calls: 1, hits: 1 },
      { displayName: '@alex', points: 1, calls: 1, hits: 0 },
    ])
    expect(store.listPendingRescoreJobs()).toEqual([
      expect.objectContaining({ kind: 'resolution', status: 'pending' }),
    ])
    afterRestart.stop()
  })

  it('emits and persists a changed resolution status', async () => {
    store = new CallStore(':memory:')
    const callWithOpenResolution: CallCard = {
      ...call,
      market: {
        ...call.market,
        resolution: {
          decidedBy: 'market rules (see Polymarket)',
          rule: 'See the Polymarket market rules.',
          status: 'open',
          url: 'https://polymarket.com/market/will-rates-be-cut',
        },
      },
    }
    store.saveCall(callWithOpenResolution)
    const clock = new FakeClock()
    const disputed = {
      ...callWithOpenResolution.market.resolution!,
      status: 'disputed' as const,
    }
    const market: MarketStatusProvider = {
      getMarket: vi.fn(async () => ({
        closed: false,
        yesPricePts: 57,
        resolution: disputed,
      })),
    }
    const onResolutionChange = vi.fn()
    const scheduler = new RescoreScheduler({
      store,
      clock,
      marketStatus: market,
      onResolutionChange,
    })

    scheduler.schedule(callWithOpenResolution)
    scheduler.start()
    clock.advance(5 * 60_000)
    await flushPromises()

    expect(onResolutionChange).toHaveBeenCalledOnce()
    expect(onResolutionChange).toHaveBeenCalledWith(call.callId, disputed)
    expect(store.getCall(call.callId)?.market.resolution?.status).toBe('disputed')
    scheduler.stop()
  })
})

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}
