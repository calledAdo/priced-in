import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerMsg } from '@pricedin/shared'
import { Session } from '../session/session.js'
import { ReplayClock } from './clock.js'
import { ReplayFeed } from './feed.js'
import { ReplayRelatedFeed } from './related-feed.js'
import { ReplayRulesExtractor } from './extractor.js'
import { loadReplay, replaySpeedFromEnv } from './load.js'
import { ReplayStt } from './stt.js'
import { VerdictRelatedTracker } from '../instruments/tracker.js'
import { replayClaimSource } from './provenance.js'

afterEach(() => vi.useRealTimers())

describe('replay providers', () => {
  it('emits wall-clock segments on an accelerated virtual clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const clock = new ReplayClock(2)
    const stt = new ReplayStt([{ startMs: 500, endMs: 1_000, text: 'Rates may fall.' }], clock)
    const received: unknown[] = []
    stt.on('segment', (segment) => received.push(segment))

    await stt.start()
    await vi.advanceTimersByTimeAsync(499)
    expect(received).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(received).toEqual([{
      text: 'Rates may fall.',
      isFinal: true,
      startMs: 10_500,
      endMs: 11_000,
    }])
    await stt.stop()
  })

  it('uses explicit replay direction hints and ignores negated matches', async () => {
    const candidate = {
      marketId: 'cut',
      question: 'Will the Fed cut?',
      yesTokenId: 'yes',
      rules: '',
      keywords: ['policy rate'],
      directionHints: [{ keyword: 'lowered our policy rate', direction: 'up' as const }],
    }
    const extractor = new ReplayRulesExtractor([candidate])
    await expect(extractor.extract('We lowered our policy rate.', [candidate])).resolves.toMatchObject([
      { marketId: 'cut', expectedDirection: 'up' },
    ])
    await expect(extractor.extract('We have not lowered our policy rate.', [candidate])).resolves.toEqual([])
  })

  it.each([
    ['fomc-2026-03-18', ['PARTLY', 'AGAINST', 'UNPRICED'], ['CONFIRMS', 'DIVERGES', 'LEADS']],
  ] as const)(
    'runs %s through a full session with liquid candidates and mixed verdicts',
    async (clipId, expectedVerdicts, expectedRelations) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-11-27T12:00:00Z'))
      const replay = await loadReplay(clipId)
      const clock = new ReplayClock(120)
      const feed = new ReplayFeed(replay.tapes, Date.parse(replay.meta.eventStartIso), clock)
      const relatedFeed = new ReplayRelatedFeed(replay.related, Date.parse(replay.meta.eventStartIso), clock)
      const messages: ServerMsg[] = []
      const session = new Session({
        marketFeed: feed,
        stt: new ReplayStt(replay.segments, clock),
        extractor: new ReplayRulesExtractor(replay.meta.markets),
        searchCandidates: async () => replay.meta.markets,
        clock,
        relatedTracker: new VerdictRelatedTracker(relatedFeed),
        initialClaimSource: (quote, checkedAt) => replayClaimSource(replay.meta, replay.segments, quote, checkedAt),
        mode: 'replay',
        sink: (message) => messages.push(message),
      })

      await session.start({ topic: replay.meta.label })
      await vi.advanceTimersByTimeAsync(3_000)

      const calls = messages.filter((message) => message.type === 'call.new')
      const listening = messages.find(
        (message) => message.type === 'session.state' && message.status === 'listening',
      )
      const finalVerdicts = messages.flatMap((message) =>
        message.type === 'call.update' && message.snapshot.final ? [message.snapshot.verdict] : [],
      )
      expect(listening).toMatchObject({ candidateCount: 3 })
      expect(calls.length).toBeGreaterThanOrEqual(3)
      expect(
        calls.every(
          (message) =>
            message.type === 'call.new' &&
            message.call.market.resolution?.decidedBy ===
              'FOMC decision (federalreserve.gov)',
        ),
      ).toBe(true)
      expect(calls.every((message) => message.type === 'call.new' && message.call.claimSource?.kind === 'fed_transcript')).toBe(true)
      expect(new Set(finalVerdicts)).toEqual(new Set(expectedVerdicts))
      expect(calls.some((message) => message.type === 'call.new' && message.call.related?.length)).toBe(true)
      const relations = calls.flatMap((message) =>
        message.type === 'call.new' ? (message.call.related ?? []).map(({ relation }) => relation) : [],
      )
      expect(new Set(relations)).toEqual(new Set(expectedRelations))
      await session.stop()
    },
  )

  it('reveals mapped tape points only through the replay clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(20_000)
    const clock = new ReplayClock(2)
    const feed = new ReplayFeed(new Map([
      ['yes', [
        { t: 900_000, mid: 40, spread: 1 },
        { t: 1_001_000, mid: 44, spread: 1 },
      ]],
    ]), 1_000_000, clock)

    await feed.subscribe(['yes'])
    expect(feed.tape('yes').points()).toEqual([{ t: -80_000, mid: 40, spread: 1 }])
    await vi.advanceTimersByTimeAsync(500)
    expect(feed.tape('yes').latest()).toEqual({ t: 21_000, mid: 44, spread: 1 })
  })

  it('reveals related instrument points on the same replay clock', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(20_000)
    const clock = new ReplayClock(2)
    const feed = new ReplayRelatedFeed([{
      venue: 'binance', symbol: 'BTC', sourceSymbol: 'BTCUSDT', label: 'BTC spot',
      points: [{ t: 900_000, price: 100 }, { t: 1_001_000, price: 101 }],
    }], 1_000_000, clock)

    await feed.subscribe('BTC')
    expect(feed.points('BTC')).toEqual([{ t: -80_000, price: 100 }])
    await vi.advanceTimersByTimeAsync(500)
    expect(feed.points('BTC').at(-1)).toEqual({ t: 21_000, price: 101 })
  })
})

describe('loadReplay', () => {
  it('loads and validates a complete replay fixture', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pricedin-replay-'))
    const directory = join(root, 'demo')
    await mkdir(directory)
    await writeFile(join(directory, 'clip.json'), JSON.stringify([{ startMs: 0, endMs: 1_000, text: 'Rates fall.' }]))
    await writeFile(join(directory, 'meta.json'), JSON.stringify({
      clipId: 'demo',
      label: 'Demo',
      sources: [{ label: 'Source', url: 'https://example.com/source' }],
      eventStartIso: '2026-01-01T12:00:00Z',
      markets: [{
        marketId: 'm',
        question: 'Will rates fall?',
        yesTokenId: 'yes',
        keywords: ['rates'],
        directionHints: [{ keyword: 'rates fall', direction: 'up' }],
      }],
      tapeResolution: '1 minute',
      notes: 'Fixture',
    }))
    await writeFile(join(directory, 'tape.json'), JSON.stringify({
      markets: [{ tokenId: 'yes', points: [{ t: 1_767_268_800_000, mid: 50, spread: 1 }] }],
    }))
    await writeFile(join(directory, 'related.json'), JSON.stringify({
      instruments: [{
        venue: 'binance', symbol: 'BTC', sourceSymbol: 'BTCUSDT', label: 'BTC spot',
        klines: [[
          1_767_268_800_000, '100', '101', '99', '100', '1', 1_767_268_859_999,
          '100', 1, '1', '100', '0',
        ]],
      }],
    }))

    const replay = await loadReplay('demo', root)
    expect(replay.meta.label).toBe('Demo')
    expect(replay.tapes.get('yes')).toHaveLength(1)
    expect(replay.related[0]?.points).toEqual([{ t: 1_767_268_859_999, price: 100 }])
  })

  it('rejects invalid speed values and traversal-like clip ids', async () => {
    expect(replaySpeedFromEnv(undefined)).toBe(1)
    expect(replaySpeedFromEnv('2')).toBe(2)
    expect(() => replaySpeedFromEnv('0')).toThrow('REPLAY_SPEED')
    await expect(loadReplay('../secret', '/tmp')).rejects.toThrow('Invalid replay clipId')
  })
})

describe('replay claim provenance', () => {
  it('requires the quote to occur in transcript text', async () => {
    const replay = await loadReplay('fomc-2026-03-18')
    const source = replayClaimSource(replay.meta, replay.segments, replay.segments[0]!.text, 123)
    expect(source).toMatchObject({ tier: 'OFFICIAL', kind: 'fed_transcript', checkedAt: 123 })
    expect(replayClaimSource(replay.meta, replay.segments, 'words not in this transcript', 123)).toBeUndefined()
  })
})
