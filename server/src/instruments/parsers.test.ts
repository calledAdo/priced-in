import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { parseBinanceKlines } from './binance.js'
import {
  HyperliquidFeed,
  parseHyperliquidAllMids,
  parseHyperliquidCandles,
  parseHyperliquidWsAllMids,
  type LiveSocket,
} from './hyperliquid.js'

const fixture = (name: string): Promise<unknown> =>
  readFile(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8').then((raw) => JSON.parse(raw) as unknown)

describe('public venue parsers', () => {
  it('parses captured Hyperliquid REST and WS payloads', async () => {
    expect(parseHyperliquidAllMids(await fixture('hyperliquid-all-mids.json')).get('BTC')).toBe(59_884.5)
    expect(parseHyperliquidCandles(await fixture('hyperliquid-candles.json'))).toEqual([
      { t: 1_795_737_659_999, price: 60_578 },
      { t: 1_795_737_719_999, price: 60_648 },
    ])
    expect(parseHyperliquidWsAllMids(await fixture('hyperliquid-ws-all-mids.json'))?.get('ETH')).toBe(1_670.45)
  })

  it('parses captured Binance 1m klines using close prices', async () => {
    expect(parseBinanceKlines(await fixture('binance-klines.json'))).toEqual([
      { t: 1_773_857_159_999, price: 71_876.57 },
      { t: 1_773_857_219_999, price: 71_890.61 },
    ])
  })
})

describe('HyperliquidFeed', () => {
  it('backfills once per symbol and shares one allMids socket', async () => {
    const socket = new FakeSocket()
    const requests: unknown[] = []
    const fakeFetch: typeof fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)) as unknown)
      const body = JSON.parse(String(init?.body)) as { type: string }
      const data = body.type === 'allMids'
        ? await fixture('hyperliquid-all-mids.json')
        : await fixture('hyperliquid-candles.json')
      return new Response(JSON.stringify(data), { status: 200 })
    }
    const feed = new HyperliquidFeed({
      fetch: fakeFetch,
      createSocket: () => socket,
      now: () => 1_795_737_700_000,
    })

    await Promise.all([feed.subscribe('BTC'), feed.subscribe('BTC')])
    socket.open()
    expect(requests).toHaveLength(2)
    expect(socket.sent).toEqual([
      JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }),
    ])
    socket.message(JSON.stringify(await fixture('hyperliquid-ws-all-mids.json')))
    expect(feed.points('BTC').at(-1)).toEqual({ t: 1_795_737_700_000, price: 59_873.5 })
    feed.close()
  })
})

class FakeSocket implements LiveSocket {
  readonly sent: string[] = []
  #open: (() => void) | undefined
  #message: ((data: string) => void) | undefined

  onOpen(listener: () => void): void { this.#open = listener }
  onMessage(listener: (data: string) => void): void { this.#message = listener }
  onError(): void {}
  send(data: string): void { this.sent.push(data) }
  close(): void {}
  open(): void { this.#open?.() }
  message(data: string): void { this.#message?.(data) }
}
