import type { CallCard, CandidateMarket, RelatedVerdict, ServerMsg, VerdictSnapshot } from '@pricedin/shared'
import { describe, expect, it, vi } from 'vitest'
import { KeywordExtractor } from '../extract/keyword.js'
import type { MarketFeed } from '../markets/polymarket.js'
import { PriceTape } from '../markets/tape.js'
import { FakeSttProvider } from '../speech/fake.js'
import { findSaidAt, Session, type SessionClock, type TimerHandle } from './session.js'
import type { RelatedTracker } from '../instruments/types.js'
import type { RoutedAsset } from '../instruments/types.js'
import type { AiClient, AiCompletionInput } from '../ai/index.js'
import { OpenMarketRouter } from '../markets/router.js'

const START = 1_700_000_000_000

class FakeClock implements SessionClock {
  #now = START
  #nextId = 1
  readonly #timers = new Map<number, { callback: () => void; intervalMs?: number; nextAt: number }>()

  now(): number {
    return this.#now
  }

  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    const id = this.#nextId++
    this.#timers.set(id, { callback, intervalMs, nextAt: this.#now + intervalMs })
    return id as unknown as TimerHandle
  }

  clearInterval(handle: TimerHandle): void {
    this.#timers.delete(handle as unknown as number)
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const id = this.#nextId++
    this.#timers.set(id, { callback, nextAt: this.#now + delayMs })
    return id as unknown as TimerHandle
  }

  clearTimeout(handle: TimerHandle): void {
    this.#timers.delete(handle as unknown as number)
  }

  advance(ms: number): void {
    const target = this.#now + ms
    while (true) {
      const due = [...this.#timers.entries()]
        .filter(([, timer]) => timer.nextAt <= target)
        .sort((left, right) => left[1].nextAt - right[1].nextAt)[0]
      if (!due) break
      this.#now = due[1].nextAt
      if (due[1].intervalMs === undefined) this.#timers.delete(due[0])
      else due[1].nextAt += due[1].intervalMs
      due[1].callback()
    }
    this.#now = target
  }
}

class FakeMarketFeed implements MarketFeed {
  readonly tapes = new Map<string, PriceTape>()
  subscribed: string[] = []
  closed = false

  async subscribe(tokenIds: string[]): Promise<void> {
    this.subscribed.push(...tokenIds)
  }

  tape(tokenId: string): PriceTape {
    let tape = this.tapes.get(tokenId)
    if (!tape) {
      tape = new PriceTape()
      this.tapes.set(tokenId, tape)
    }
    return tape
  }

  close(): void {
    this.closed = true
  }
}

const candidate: CandidateMarket = {
  marketId: 'btc-market',
  question: 'Will Bitcoin rise?',
  yesTokenId: 'btc-yes',
  rules: '',
  keywords: ['bitcoin'],
}

describe('Session', () => {
  it('excludes candidates outside 1-99 points after the feed backfill', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    const candidates = [
      { ...candidate, marketId: 'low', yesTokenId: 'low-token' },
      { ...candidate, marketId: 'lower-bound', yesTokenId: 'lower-token' },
      { ...candidate, marketId: 'upper-bound', yesTokenId: 'upper-token' },
      { ...candidate, marketId: 'high', yesTokenId: 'high-token' },
      { ...candidate, marketId: 'unknown', yesTokenId: 'unknown-token' },
    ]
    feed.tape('low-token').push({ t: START, mid: 0.9, spread: 1 })
    feed.tape('lower-token').push({ t: START, mid: 1, spread: 1 })
    feed.tape('upper-token').push({ t: START, mid: 99, spread: 1 })
    feed.tape('high-token').push({ t: START, mid: 99.1, spread: 1 })
    const events: ServerMsg[] = []
    const extractedCandidateIds: string[][] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([
        { text: 'Bitcoin will rise strongly.', isFinal: true, startMs: START, endMs: START },
      ]),
      extractor: {
        extract: async (_window, selected) => {
          extractedCandidateIds.push(selected.map(({ marketId }) => marketId))
          return []
        },
      },
      searchCandidates: async () => candidates,
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()

    expect(feed.subscribed).toEqual(candidates.map(({ yesTokenId }) => yesTokenId))
    expect(extractedCandidateIds).toEqual([['lower-bound', 'upper-bound', 'unknown']])
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session.state',
      status: 'listening',
      candidateCount: 3,
    }))
    await session.stop()
  })

  it('runs a complete call from grounded transcript through a frozen final verdict', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    const tape = feed.tape(candidate.yesTokenId)
    const stt = new FakeSttProvider([
      { text: 'Bitcoin will rise strongly.', isFinal: true, startMs: START - 500, endMs: START },
    ])
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: feed,
      stt,
      extractor: new KeywordExtractor(),
      searchCandidates: async () => [candidate],
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    expect(events.some((event) => event.type === 'call.new')).toBe(false)

    tape.push({ t: START - 600_000, mid: 50, spread: 1 })
    tape.push({ t: START, mid: 50, spread: 1 })
    clock.advance(2_000)
    await flushPromises()

    const created = events.find((event) => event.type === 'call.new')
    expect(created?.type === 'call.new' && created.call.snapshot.verdict).toBe('UNPRICED')

    tape.push({ t: START + 10_000, mid: 52, spread: 1 })
    clock.advance(6_000)
    await flushPromises()
    const liveUpdates = events.filter((event) => event.type === 'call.update')
    const latestLive = liveUpdates.at(-1)
    expect(latestLive?.type === 'call.update' ? latestLive.snapshot.verdict : undefined).toBe('PRICED_IN')

    clock.advance(50_000)
    await flushPromises()
    const finalUpdates = events.filter((event) => event.type === 'call.update')
    const latestFinal = finalUpdates.at(-1)
    expect(latestFinal?.type === 'call.update' ? latestFinal.snapshot.final : false).toBe(true)

    const updateCount = finalUpdates.length
    tape.push({ t: START + 61_000, mid: 40, spread: 1 })
    clock.advance(5_000)
    await flushPromises()
    expect(events.filter((event) => event.type === 'call.update')).toHaveLength(updateCount)

    await session.stop()
    expect(feed.closed).toBe(true)
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'session.state', status: 'stopped' }),
    )
  })

  it('builds ranked per-market impacts and adds a line once its tape is ready', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    const later: CandidateMarket = {
      marketId: 'march-cut',
      question: 'Will there be a rate cut by March?',
      yesTokenId: 'march-yes',
      rules: '',
      keywords: [],
    }
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 40, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 41, spread: 1 })
    const quote = 'The Committee decided to lower the target range by a quarter point.'
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([{ text: quote, isFinal: true, startMs: START - 500, endMs: START }]),
      extractor: { extract: async () => [
        {
          quote, event: 'Fed cuts target range', marketId: candidate.marketId,
          expectedDirection: 'up', materiality: 0.95, impact: 1, relation: 'direct',
          reason: 'The decision resolves this market', assets: [{ symbol: 'BTC', impact: 0.4 }],
        },
        {
          quote, event: 'Fed cuts target range', marketId: later.marketId,
          expectedDirection: 'up', materiality: 0.2, impact: 0.8, relation: 'second_order',
          reason: 'An earlier cut raises later-cut odds',
        },
      ] },
      searchCandidates: async () => [candidate, later],
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Fed' })
    clock.advance(2_000)
    await flushPromises()
    const created = events.find((event) => event.type === 'call.new')
    expect(created?.type === 'call.new' ? created.call : undefined).toMatchObject({
      market: { marketId: candidate.marketId },
      impact: 1,
    })
    expect(created?.type === 'call.new' ? created.call.impacts : undefined).toBeUndefined()

    feed.tape(later.yesTokenId).push({ t: START - 600_000, mid: 58, spread: 1 })
    feed.tape(later.yesTokenId).push({ t: START, mid: 60, spread: 1 })
    feed.tape(later.yesTokenId).push({ t: START + 3_000, mid: 64, spread: 1 })
    clock.advance(1_000)
    const update = events.filter((event) => event.type === 'call.update').at(-1)
    expect(update?.type === 'call.update' ? update.impacts : undefined).toEqual([
      expect.objectContaining({
        marketId: later.marketId,
        label: 'there be a rate cut by March',
        impact: 0.8,
        relation: 'second_order',
        snapshot: expect.objectContaining({ priceAtQuote: 60, priceNow: 64, movePts: 4 }),
      }),
    ])
    await session.stop()
  })

  it('drops a grounded call when quote words are below configured confidence', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const debug: string[] = []
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([{
        text: 'Bitcoin will rise strongly.',
        isFinal: true,
        startMs: START - 500,
        endMs: START,
        words: [
          { text: 'bitcoin', start: START - 500, end: START - 400, confidence: 0.9 },
          { text: 'will', start: START - 400, end: START - 300, confidence: 0.4 },
          { text: 'rise', start: START - 300, end: START - 200, confidence: 0.4 },
          { text: 'strongly', start: START - 200, end: START, confidence: 0.4 },
        ],
      }]),
      extractor: new KeywordExtractor(),
      searchCandidates: async () => [candidate],
      confidenceThresholds: { mean: 0.75, criticalToken: 0.5 },
      debug: (line) => debug.push(line),
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()

    expect(events.some((event) => event.type === 'call.new')).toBe(false)
    expect(debug).toEqual([expect.stringContaining('mean word confidence')])
    await session.stop()
  })

  it('attaches related verdicts to new calls and tick updates', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const relatedTracker = new FakeRelatedTracker()
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([
        { text: 'Bitcoin will rise strongly.', isFinal: true, startMs: START - 500, endMs: START },
      ]),
      extractor: new KeywordExtractor(),
      searchCandidates: async () => [candidate],
      relatedTracker,
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    const created = events.find((event) => event.type === 'call.new')
    expect(created?.type === 'call.new' ? created.call.related : undefined).toEqual([
      expect.objectContaining({ symbol: 'BTC', relation: 'QUIET' }),
    ])

    clock.advance(1_000)
    const update = events.find((event) => event.type === 'call.update')
    expect(update?.type === 'call.update' ? update.related : undefined).toEqual([
      expect.objectContaining({ symbol: 'BTC' }),
    ])
    expect(relatedTracker.attached).toHaveLength(1)
    await session.stop()
    expect(relatedTracker.closed).toBe(true)
  })

  it('continues calls and logs only once when the related venue fails', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const errors: Error[] = []
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([
        { text: 'Bitcoin will rise strongly.', isFinal: true, startMs: START - 500, endMs: START },
      ]),
      extractor: new KeywordExtractor(),
      searchCandidates: async () => [candidate],
      relatedTracker: new FailingRelatedTracker(),
      reportError: (error) => errors.push(error),
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    clock.advance(3_000)

    expect(events.some((event) => event.type === 'call.new')).toBe(true)
    expect(events.some((event) => event.type === 'call.update')).toBe(true)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('venue unavailable')
    await session.stop()
  })

  it('emits source upgrades after call.new and rechecks the Fed feed at +5 and +30 minutes', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const events: ServerMsg[] = []
    const sourceUpgrades: CallCard[] = []
    const delayedChecks: number[] = []
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([
        { text: 'Bitcoin will rise strongly.', isFinal: true, startMs: START - 500, endMs: START },
      ]),
      extractor: new KeywordExtractor(),
      searchCandidates: async () => [candidate],
      confirmer: {
        name: 'calendar',
        confirm: async () => ({ tier: 'ATTRIBUTED', kind: 'fomc_calendar', label: 'FOMC presser, live', checkedAt: clock.now() }),
      },
      delayedConfirmer: {
        name: 'fed-feed',
        confirm: async () => {
          delayedChecks.push(clock.now())
          return { tier: 'OFFICIAL', kind: 'fed_feed', label: 'federalreserve.gov 14:00', checkedAt: clock.now() }
        },
      },
      clock,
      sink: (event) => events.push(event),
      onSourceUpgrade: (call) => sourceUpgrades.push(structuredClone(call)),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    const newIndex = events.findIndex((event) => event.type === 'call.new')
    const sourceIndex = events.findIndex((event) => event.type === 'call.source')
    expect(newIndex).toBeGreaterThanOrEqual(0)
    expect(sourceIndex).toBeGreaterThan(newIndex)
    expect(events[sourceIndex]).toMatchObject({ type: 'call.source', claimSource: { tier: 'ATTRIBUTED' } })
    expect(sourceUpgrades).toHaveLength(1)
    expect(sourceUpgrades[0]?.claimSource?.tier).toBe('ATTRIBUTED')

    clock.advance(5 * 60_000)
    await flushPromises()
    expect(delayedChecks).toEqual([START + 2_000 + 5 * 60_000])
    expect(events.filter((event) => event.type === 'call.source').at(-1)).toMatchObject({
      type: 'call.source', claimSource: { tier: 'OFFICIAL' },
    })
    expect(sourceUpgrades.at(-1)?.claimSource?.tier).toBe('OFFICIAL')

    clock.advance(25 * 60_000)
    await flushPromises()
    expect(delayedChecks).toEqual([
      START + 2_000 + 5 * 60_000,
      START + 2_000 + 30 * 60_000,
    ])
    await session.stop()
  })

  it('tops up an open session with a searched market and a routed SOL perpetual', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    const solCandidate: CandidateMarket = {
      marketId: 'sol-etf',
      question: 'Will a Solana ETF be approved?',
      yesTokenId: 'sol-yes',
      rules: '',
      keywords: ['solana', 'etf'],
    }
    feed.tape(solCandidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(solCandidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const relatedTracker = new RoutedRelatedTracker()
    const search = vi.fn(async () => [solCandidate])
    const router = new OpenMarketRouter({
      aiClient: new SessionAiClient({
        isClaim: true,
        queries: ['Solana ETF approval'],
        assets: [{ symbol: 'SOL', direction: 'up' }],
      }),
      search,
      universe: { symbols: async () => new Set(['BTC', 'SOL']) },
    })
    const events: ServerMsg[] = []
    const quote = 'The SEC approved the Solana ETF.'
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([{ text: quote, isFinal: true, startMs: START - 500, endMs: START }]),
      extractor: { extract: async () => [{
        quote, event: 'SEC approves Solana ETF', marketId: solCandidate.marketId,
        expectedDirection: 'up', materiality: 0.9,
      }] },
      searchCandidates: async () => { throw new Error('open preset must not prefetch') },
      marketRouter: router,
      relatedTracker,
      presetId: 'open',
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Anything (auto-match)' })
    clock.advance(2_000)
    await flushPromises()

    expect(search).toHaveBeenCalledWith('Solana ETF approval')
    expect(feed.subscribed).toContain('sol-yes')
    const created = events.find((event) => event.type === 'call.new')
    expect(created?.type === 'call.new' ? created.call.market.marketId : undefined).toBe('sol-etf')
    expect(created?.type === 'call.new' ? created.call.related?.[0]?.label : undefined).toBe('SOL-PERP')
    await session.stop()
  })

  it('announces keyword mode for an open session without AI', async () => {
    const events: ServerMsg[] = []
    const session = new Session({
      marketFeed: new FakeMarketFeed(),
      stt: new FakeSttProvider(),
      extractor: { extract: async () => [] },
      searchCandidates: async () => { throw new Error('open preset must not prefetch') },
      marketRouter: { mode: 'keyword', route: async () => ({ candidates: [], assets: [] }) },
      presetId: 'open',
      clock: new FakeClock(),
      sink: (event) => events.push(event),
    })
    await session.start({ topic: 'Anything (auto-match)' })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session.state',
      status: 'listening',
      detail: 'auto-match: keyword mode',
    }))
    await session.stop()
  })

  it('continues extraction against existing candidates when routing times out', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START - 600_000, mid: 50, spread: 1 })
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const events: ServerMsg[] = []
    const errors: Error[] = []
    const quote = 'The regulator approved Bitcoin access.'
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([{ text: quote, isFinal: true, startMs: START - 500, endMs: START }]),
      extractor: { extract: async () => [{
        quote, event: 'Bitcoin access approved', marketId: candidate.marketId,
        expectedDirection: 'up', materiality: 0.8,
      }] },
      searchCandidates: async () => [candidate],
      marketRouter: { route: async () => { throw new Error('router timed out') } },
      reportError: (error) => errors.push(error),
      clock,
      sink: (event) => events.push(event),
    })

    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    expect(errors[0]?.message).toContain('router timed out')
    expect(events.some((event) => event.type === 'call.new')).toBe(true)
    await session.stop()
  })

  it('drops a model extraction whose marketId is outside the candidate set', async () => {
    const clock = new FakeClock()
    const feed = new FakeMarketFeed()
    feed.tape(candidate.yesTokenId).push({ t: START, mid: 50, spread: 1 })
    const events: ServerMsg[] = []
    const quote = 'The regulator approved Bitcoin access.'
    const session = new Session({
      marketFeed: feed,
      stt: new FakeSttProvider([{ text: quote, isFinal: true, startMs: START - 500, endMs: START }]),
      extractor: { extract: async () => [{
        quote, event: 'invented market', marketId: 'not-a-candidate',
        expectedDirection: 'up', materiality: 0.9,
      }] },
      searchCandidates: async () => [candidate],
      clock,
      sink: (event) => events.push(event),
    })
    await session.start({ topic: 'Bitcoin' })
    clock.advance(2_000)
    await flushPromises()
    expect(events.some((event) => event.type === 'call.new')).toBe(false)
    await session.stop()
  })
})

describe('findSaidAt', () => {
  it('maps a quote spanning segments to the end of the segment containing its final word', () => {
    expect(
      findSaidAt(
        [
          { text: 'We are prepared to', isFinal: true, startMs: 100, endMs: 200 },
          { text: 'cut rates today.', isFinal: true, startMs: 201, endMs: 300 },
          { text: 'Next question.', isFinal: true, startMs: 301, endMs: 400 },
        ],
        'prepared to cut rates',
      ),
    ).toBe(300)
  })
})

async function flushPromises(): Promise<void> {
  // Drain every pending microtask chain (the related attach races a timeout).
  await new Promise<void>((resolve) => setImmediate(resolve))
}

class FakeRelatedTracker implements RelatedTracker {
  readonly attached: string[] = []
  closed = false

  async attach(call: { callId: string }): Promise<void> { this.attached.push(call.callId) }
  snapshot(_callId: string, primary: VerdictSnapshot): RelatedVerdict[] {
    return [{
      venue: 'hyperliquid', symbol: 'BTC', label: 'BTC-PERP', link: 'should_move',
      expectedDirection: 'up', priceNow: 97_140,
      snapshot: { ...primary, priceAtQuote: 0, priceNow: 0, movePts: 0, noisePts: 2, z: 0 },
      relation: 'QUIET',
    }]
  }
  close(): void { this.closed = true }
}

class FailingRelatedTracker implements RelatedTracker {
  async attach(): Promise<void> { throw new Error('venue unavailable') }
  snapshot(): undefined { throw new Error('venue unavailable') }
  close(): void {}
}

class SessionAiClient implements AiClient {
  constructor(private readonly value: unknown) {}
  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    return input.schema.parse(this.value)
  }
}

class RoutedRelatedTracker implements RelatedTracker {
  #assets: readonly RoutedAsset[] = []

  setRoutedAssets(assets: readonly RoutedAsset[]): void { this.#assets = assets }
  async attach(): Promise<void> {}
  snapshot(_callId: string, primary: VerdictSnapshot): RelatedVerdict[] | undefined {
    return this.#assets.map(({ symbol, direction }) => ({
      venue: 'hyperliquid', symbol, label: `${symbol}-PERP`, link: 'should_move',
      expectedDirection: direction, priceNow: 100,
      snapshot: { ...primary, priceAtQuote: 0, priceNow: 0, movePts: 0, noisePts: 2, z: 0 },
      relation: 'QUIET',
    }))
  }
  close(): void {}
}
