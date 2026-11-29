import type { CallCard } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { VerdictRelatedTracker } from './tracker.js'
import type { InstrumentFeed, InstrumentPoint } from './types.js'

const call: CallCard = {
  callId: 'call-1',
  sessionId: 'session-1',
  saidAt: 1_000_000,
  quote: 'The Fed may hike.',
  event: 'A hike became more likely',
  expectedDirection: 'up',
  market: { marketId: 'fed-hike', question: 'Will the Fed hike rates?', yesTokenId: 'yes' },
  windowEndsAt: 1_060_000,
  snapshot: {
    verdict: 'PARTLY', priceAtQuote: 50, priceNow: 51, movePts: 1, noisePts: 0.5,
    z: 2, spreadPts: 1, final: false,
  },
}

it('computes a related verdict and cross-venue relation on a bps tape', async () => {
  const feed = new FakeInstrumentFeed([
    { t: 400_000, price: 100 },
    { t: 1_000_000, price: 100 },
    { t: 1_010_000, price: 100 },
  ])
  const tracker = new VerdictRelatedTracker(feed)
  await tracker.attach(call)

  expect(tracker.snapshot(call.callId, call.snapshot, 1_010_000)).toEqual([
    expect.objectContaining({
      venue: 'binance', symbol: 'BTC', label: 'BTC spot', expectedDirection: 'down',
      relation: 'LAGS', priceNow: 100,
      snapshot: expect.objectContaining({ movePts: 0, noisePts: 2 }),
    }),
  ])
  expect(Math.abs(tracker.snapshot(call.callId, call.snapshot, 1_010_000)?.[0]?.snapshot.z ?? 1)).toBe(0)
  expect(feed.subscribed).toEqual(['BTC'])
})

it('uses AI-scored assets ahead of the heuristic and preserves impact', async () => {
  const feed = new FakeInstrumentFeed([
    { t: 400_000, price: 100 },
    { t: 1_000_000, price: 100 },
    { t: 1_010_000, price: 101 },
  ])
  const tracker = new VerdictRelatedTracker(feed)
  await tracker.attach(call, [{ symbol: 'BTC', impact: 0.4 }])

  expect(tracker.snapshot(call.callId, call.snapshot, 1_010_000)).toEqual([
    expect.objectContaining({ symbol: 'BTC', expectedDirection: 'up', impact: 0.4 }),
  ])
})

class FakeInstrumentFeed implements InstrumentFeed {
  readonly venue = 'binance' as const
  readonly subscribed: string[] = []
  constructor(private readonly data: readonly InstrumentPoint[]) {}
  label(): string { return 'BTC spot' }
  async subscribe(symbol: string): Promise<void> { this.subscribed.push(symbol) }
  points(): readonly InstrumentPoint[] { return this.data }
  close(): void {}
}
