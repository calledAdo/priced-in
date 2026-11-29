import WebSocket, { type RawData } from 'ws'
import { z } from 'zod'
import type { InstrumentFeed, InstrumentPoint } from './types.js'

const INFO_URL = 'https://api.hyperliquid.xyz/info'
const WS_URL = 'wss://api.hyperliquid.xyz/ws'
const BACKFILL_MS = 15 * 60_000
const REQUEST_TIMEOUT_MS = 5_000

const NumericString = z.string().refine((value) => Number.isFinite(Number(value)), 'Expected numeric string')
const AllMidsSchema = z.record(z.string(), NumericString)
const CandleSchema = z.object({
  t: z.number().int().nonnegative(),
  T: z.number().int().nonnegative(),
  s: z.string(),
  i: z.string(),
  o: NumericString,
  c: NumericString,
  h: NumericString,
  l: NumericString,
  v: NumericString,
  n: z.number().int().nonnegative(),
})
const WsAllMidsSchema = z.object({
  channel: z.literal('allMids'),
  data: z.object({ mids: AllMidsSchema }),
})

export function parseHyperliquidAllMids(value: unknown): ReadonlyMap<string, number> {
  return new Map(Object.entries(AllMidsSchema.parse(value)).map(([symbol, price]) => [symbol, Number(price)]))
}

export function parseHyperliquidCandles(value: unknown): InstrumentPoint[] {
  return z.array(CandleSchema).parse(value).map((candle) => ({ t: candle.T, price: Number(candle.c) }))
}

export function parseHyperliquidWsAllMids(value: unknown): ReadonlyMap<string, number> | undefined {
  if (!isAllMidsMessage(value)) return undefined
  const parsed = WsAllMidsSchema.parse(value)
  return parseHyperliquidAllMids(parsed.data.mids)
}

export interface LiveSocket {
  onOpen(listener: () => void): void
  onMessage(listener: (data: string) => void): void
  onError(listener: (error: unknown) => void): void
  send(data: string): void
  close(): void
}

export interface HyperliquidDependencies {
  fetch?: typeof fetch
  createSocket?: () => LiveSocket
  now?: () => number
  reportError?: (error: Error) => void
}

export class HyperliquidFeed implements InstrumentFeed {
  readonly venue = 'hyperliquid' as const
  readonly #points = new Map<string, InstrumentPoint[]>()
  readonly #subscriptions = new Map<string, Promise<void>>()
  readonly #fetch: typeof fetch
  readonly #createSocket: () => LiveSocket
  readonly #now: () => number
  readonly #reportError: (error: Error) => void
  #socket: LiveSocket | undefined
  #closed = false
  #reportedSocketError = false

  constructor(dependencies: HyperliquidDependencies = {}) {
    this.#fetch = dependencies.fetch ?? fetch
    this.#createSocket = dependencies.createSocket ?? (() => new NodeLiveSocket(WS_URL))
    this.#now = dependencies.now ?? Date.now
    this.#reportError = dependencies.reportError ?? ((error) => console.error(`Hyperliquid feed: ${error.message}`))
  }

  label(symbol: string): string {
    return `${symbol}-PERP`
  }

  subscribe(symbol: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Hyperliquid feed is closed'))
    const normalized = symbol.toUpperCase()
    const existing = this.#subscriptions.get(normalized)
    if (existing) return existing
    const subscription = this.#backfill(normalized)
    this.#subscriptions.set(normalized, subscription)
    this.#ensureSocket()
    return subscription
  }

  points(symbol: string): readonly InstrumentPoint[] {
    return this.#points.get(symbol.toUpperCase()) ?? []
  }

  close(): void {
    this.#closed = true
    this.#socket?.close()
    this.#socket = undefined
  }

  async #backfill(symbol: string): Promise<void> {
    const endTime = this.#now()
    const [candlesResponse, midsResponse] = await Promise.all([
      this.#fetch(INFO_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'candleSnapshot',
          req: { coin: symbol, interval: '1m', startTime: endTime - BACKFILL_MS, endTime },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
      this.#fetch(INFO_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'allMids' }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    ])
    if (!candlesResponse.ok) throw new Error(`Hyperliquid candles returned HTTP ${candlesResponse.status}`)
    if (!midsResponse.ok) throw new Error(`Hyperliquid allMids returned HTTP ${midsResponse.status}`)
    const candles = parseHyperliquidCandles(await candlesResponse.json())
    const current = parseHyperliquidAllMids(await midsResponse.json()).get(symbol)
    if (current === undefined) throw new Error(`Hyperliquid allMids has no ${symbol}`)
    this.#replacePoints(symbol, [...candles, { t: endTime, price: current }])
  }

  #ensureSocket(): void {
    if (this.#socket) return
    const socket = this.#createSocket()
    this.#socket = socket
    socket.onOpen(() => {
      socket.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'allMids' } }))
    })
    socket.onMessage((data) => this.#onMessage(data))
    socket.onError((error) => {
      if (this.#reportedSocketError) return
      this.#reportedSocketError = true
      this.#reportError(toError(error))
    })
  }

  #onMessage(data: string): void {
    try {
      const mids = parseHyperliquidWsAllMids(JSON.parse(data) as unknown)
      if (!mids) return
      const t = this.#now()
      for (const symbol of this.#subscriptions.keys()) {
        const price = mids.get(symbol)
        if (price !== undefined) this.#appendPoint(symbol, { t, price })
      }
    } catch (error) {
      if (this.#reportedSocketError) return
      this.#reportedSocketError = true
      this.#reportError(toError(error))
    }
  }

  #replacePoints(symbol: string, points: readonly InstrumentPoint[]): void {
    const unique = new Map<number, InstrumentPoint>()
    for (const point of points) unique.set(point.t, point)
    this.#points.set(symbol, [...unique.values()].sort((left, right) => left.t - right.t))
  }

  #appendPoint(symbol: string, point: InstrumentPoint): void {
    const points = this.#points.get(symbol) ?? []
    const last = points.at(-1)
    if (last?.t === point.t) points[points.length - 1] = point
    else points.push(point)
    this.#points.set(symbol, points)
  }
}

class NodeLiveSocket implements LiveSocket {
  readonly #socket: WebSocket

  constructor(url: string) {
    this.#socket = new WebSocket(url)
  }

  onOpen(listener: () => void): void {
    this.#socket.on('open', listener)
  }

  onMessage(listener: (data: string) => void): void {
    this.#socket.on('message', (data: RawData) => listener(rawDataToString(data)))
  }

  onError(listener: (error: unknown) => void): void {
    this.#socket.on('error', listener)
  }

  send(data: string): void {
    this.#socket.send(data)
  }

  close(): void {
    this.#socket.close()
  }
}

function rawDataToString(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function isAllMidsMessage(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'channel' in value && value.channel === 'allMids'
}
