import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { fetchPriceHistory, parseMarketMessage, PolymarketFeed, searchCandidates } from './polymarket.js'

describe('searchCandidates', () => {
  it('parses nested open YES/NO markets and JSON-encoded arrays', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          events: [
            {
              markets: [
                {
                  id: 'm1',
                  slug: 'will-bitcoin-rise',
                  question: 'Will Bitcoin rise?',
                  description: 'The resolution source for this market is Chainlink.',
                  resolutionSource: 'https://data.chain.link/streams/btc-usd',
                  umaResolutionStatus: 'proposed',
                  active: true,
                  closed: false,
                  enableOrderBook: true,
                  outcomes: '["Yes","No"]',
                  clobTokenIds: '["yes","no"]',
                },
                {
                  id: 'closed',
                  question: 'Old market',
                  active: true,
                  closed: true,
                  enableOrderBook: true,
                  outcomes: ['Yes', 'No'],
                  clobTokenIds: ['a', 'b'],
                },
              ],
            },
          ],
        }),
      ),
    )

    await expect(searchCandidates('Bitcoin', 8, fetchMock)).resolves.toEqual([
      expect.objectContaining({
        marketId: 'm1',
        yesTokenId: 'yes',
        noTokenId: 'no',
        resolution: {
          decidedBy: 'Chainlink price feed',
          rule: 'The resolution source for this market is Chainlink.',
          status: 'proposed',
          url: 'https://polymarket.com/market/will-bitcoin-rise',
        },
      }),
    ])
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/public-search?')
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('parseMarketMessage', () => {
  it('parses the captured real price_change fixture into point values', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/price-change.json', import.meta.url), 'utf8'),
    ) as unknown
    const updates = parseMarketMessage(fixture)

    expect(updates).toHaveLength(2)
    expect(updates[0]).toEqual({
      tokenId: '85018771040504133948671693510362523238261537303634040881583814567953191533123',
      point: { t: 1_795_777_510_366, mid: 99.95, spread: expect.closeTo(0.1) },
    })
  })

  it('selects the highest bid and lowest ask from a book frame', () => {
    const updates = parseMarketMessage({
      event_type: 'book',
      asset_id: 'token',
      timestamp: '1700000000',
      bids: [{ price: '0.4' }, { price: '0.45' }],
      asks: [{ price: '0.6' }, { price: '0.55' }],
    })
    expect(updates).toEqual([
      { tokenId: 'token', point: { t: 1_700_000_000_000, mid: 50, spread: 10 } },
    ])
  })
})

describe('fetchPriceHistory', () => {
  it('converts probability and seconds while applying the documented spread assumption', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ history: [{ t: 1_700_000_000, p: 0.42 }] })))

    await expect(fetchPriceHistory('token', 1_700_000_000_000, 1_700_000_060_000, 1, fetchMock)).resolves.toEqual([
      { t: 1_700_000_000_000, mid: 42, spread: 1 },
    ])
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('fidelity=1')
  })
})

describe('PolymarketFeed history warm-up', () => {
  it('backfills the preceding 24 hours before subscribe resolves', async () => {
    const now = 1_700_000_900_000
    const historyFetcher = vi.fn(async () => [
      { t: now - 600_000, mid: 40, spread: 1 },
      { t: now, mid: 42, spread: 1 },
    ])
    const feed = new PolymarketFeed('unused', vi.fn(), historyFetcher, () => now, false)

    await feed.subscribe(['token'])

    expect(historyFetcher).toHaveBeenCalledWith('token', now - 24 * 60 * 60_000, now, 1)
    expect(feed.tape('token').points()).toHaveLength(2)
    feed.close()
  })
})
