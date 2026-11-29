import type { CandidateMarket, TapePoint } from '@pricedin/shared'
import WebSocket, { type RawData } from 'ws'
import { extractResolution } from '../sources/resolution.js'
import { PriceTape } from './tape.js'

const GAMMA_SEARCH_URL = 'https://gamma-api.polymarket.com/public-search'
const HISTORY_URL = 'https://clob.polymarket.com/prices-history'
const MARKET_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market'
const HISTORY_SPREAD_PTS = 1
const PING_INTERVAL_MS = 10_000
const MAX_RECONNECT_MS = 30_000
const HISTORY_LOOKBACK_MS = 24 * 60 * 60_000
const HISTORY_TIMEOUT_MS = 5_000
const SEARCH_TIMEOUT_MS = 2_500

type Fetch = typeof fetch

export interface MarketFeed {
  subscribe(tokenIds: string[]): Promise<void>
  tape(tokenId: string): PriceTape
  close(): void
}

interface GammaMarket {
  id?: unknown
  slug?: unknown
  question?: unknown
  description?: unknown
  resolutionSource?: unknown
  umaResolutionStatus?: unknown
  outcomes?: unknown
  clobTokenIds?: unknown
  active?: unknown
  closed?: unknown
  enableOrderBook?: unknown
}

/** Finder-private search metadata. It is stripped before candidates cross the finder boundary. */
export interface MarketSearchCandidate extends CandidateMarket {
  eventTitle: string
}

interface BookState {
  bid?: number
  ask?: number
}

export async function searchCandidates(
  topic: string,
  limit = 8,
  signalOrFetch?: AbortSignal | Fetch,
  providedFetch: Fetch = fetch,
): Promise<MarketSearchCandidate[]> {
  if (topic.trim().length === 0) return []
  const signal = typeof signalOrFetch === 'function' ? undefined : signalOrFetch
  const fetchImpl = typeof signalOrFetch === 'function' ? signalOrFetch : providedFetch
  const url = new URL(GAMMA_SEARCH_URL)
  url.searchParams.set('q', topic)
  const timeoutSignal = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  const response = await fetchImpl(url, {
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  })
  if (!response.ok) throw new Error(`Gamma search failed with HTTP ${response.status}`)

  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.events)) {
    throw new Error('Gamma search returned an unexpected response shape')
  }

  const candidates: MarketSearchCandidate[] = []
  for (const event of payload.events) {
    if (!isRecord(event) || !Array.isArray(event.markets)) continue
    const eventTitle = typeof event.title === 'string' ? event.title : ''
    for (const value of event.markets) {
      const candidate = parseGammaMarket(value as GammaMarket, topic, eventTitle)
      if (candidate) candidates.push(candidate)
      if (candidates.length >= limit) return candidates
    }
  }
  return candidates
}

function parseGammaMarket(
  market: GammaMarket,
  topic: string,
  eventTitle: string,
): MarketSearchCandidate | undefined {
  if (
    typeof market.id !== 'string' ||
    typeof market.question !== 'string' ||
    market.active !== true ||
    market.closed === true ||
    market.enableOrderBook !== true
  ) {
    return undefined
  }

  const outcomes = parseStringArray(market.outcomes)
  const tokenIds = parseStringArray(market.clobTokenIds)
  if (!outcomes || !tokenIds || outcomes.length !== 2 || tokenIds.length !== 2) return undefined
  const yesIndex = outcomes.findIndex((outcome) => outcome.toLocaleLowerCase('en-US') === 'yes')
  const noIndex = outcomes.findIndex((outcome) => outcome.toLocaleLowerCase('en-US') === 'no')
  if (yesIndex < 0 || noIndex < 0) return undefined

  return {
    marketId: market.id,
    question: market.question,
    yesTokenId: tokenIds[yesIndex]!,
    noTokenId: tokenIds[noIndex],
    rules: typeof market.description === 'string' ? market.description : '',
    keywords: buildKeywords(topic, market.question),
    resolution: extractResolution(market),
    eventTitle,
  }
}

export async function fetchPriceHistory(
  tokenId: string,
  startTs: number,
  endTs: number,
  fidelityMin = 1,
  fetchImpl: Fetch = fetch,
): Promise<TapePoint[]> {
  const url = new URL(HISTORY_URL)
  url.searchParams.set('market', tokenId)
  url.searchParams.set('startTs', String(Math.floor(startTs / 1_000)))
  url.searchParams.set('endTs', String(Math.floor(endTs / 1_000)))
  url.searchParams.set('fidelity', String(fidelityMin))
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`Price history failed with HTTP ${response.status}`)

  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.history)) {
    throw new Error('Price history returned an unexpected response shape')
  }

  return payload.history.flatMap((value): TapePoint[] => {
    if (!isRecord(value)) return []
    const t = numeric(value.t)
    const probability = numeric(value.p)
    if (t === undefined || probability === undefined || probability < 0 || probability > 1) return []
    return [{ t: normalizeEpochMs(t), mid: probability * 100, spread: HISTORY_SPREAD_PTS }]
  })
}

export class PolymarketFeed implements MarketFeed {
  readonly #tapes = new Map<string, PriceTape>()
  readonly #subscriptions = new Set<string>()
  readonly #books = new Map<string, BookState>()
  #socket: WebSocket | undefined
  #pingTimer: NodeJS.Timeout | undefined
  #reconnectTimer: NodeJS.Timeout | undefined
  #reconnectAttempt = 0
  #closed = false

  constructor(
    private readonly url = MARKET_WS_URL,
    private readonly reportError: (error: Error) => void = (error) => console.error(error.message),
    private readonly historyFetcher: typeof fetchPriceHistory = fetchPriceHistory,
    private readonly now: () => number = Date.now,
    private readonly connectLive = true,
  ) {}

  async subscribe(tokenIds: string[]): Promise<void> {
    const added: string[] = []
    for (const tokenId of tokenIds) {
      if (!tokenId || this.#subscriptions.has(tokenId)) continue
      this.#subscriptions.add(tokenId)
      this.#tapes.set(tokenId, new PriceTape())
      added.push(tokenId)
    }
    if (added.length === 0 || this.#closed) return

    if (this.connectLive) {
      if (this.#socket?.readyState === WebSocket.OPEN) this.#sendSubscription(added)
      else if (!this.#socket || this.#socket.readyState === WebSocket.CLOSED) this.#connect()
    }

    const end = this.now()
    const warmup = Promise.allSettled(
      added.map(async (tokenId) => {
        const points = await this.historyFetcher(tokenId, end - HISTORY_LOOKBACK_MS, end, 1)
        for (const point of points) this.tape(tokenId).push(point)
      }),
    ).then((results) => {
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.reportError(
            new Error(`Price history warm-up failed for ${added[index]}`, { cause: result.reason }),
          )
        }
      })
    })

    try {
      await withTimeout(warmup, HISTORY_TIMEOUT_MS, 'Price history warm-up timed out')
    } catch (error) {
      this.reportError(toError(error, 'Price history warm-up failed'))
    }
  }

  tape(tokenId: string): PriceTape {
    let tape = this.#tapes.get(tokenId)
    if (!tape) {
      tape = new PriceTape()
      this.#tapes.set(tokenId, tape)
    }
    return tape
  }

  close(): void {
    this.#closed = true
    if (this.#pingTimer) clearInterval(this.#pingTimer)
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer)
    this.#socket?.close()
    this.#socket = undefined
  }

  #connect(): void {
    if (this.#closed || this.#subscriptions.size === 0) return
    const socket = new WebSocket(this.url)
    this.#socket = socket

    socket.on('open', () => {
      this.#reconnectAttempt = 0
      this.#sendSubscription([...this.#subscriptions])
      if (this.#pingTimer) clearInterval(this.#pingTimer)
      this.#pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send('PING')
      }, PING_INTERVAL_MS)
    })
    socket.on('message', (data) => this.#handleMessage(data))
    socket.on('error', (error) => {
      if (!this.#closed) this.reportError(toError(error, 'Polymarket WebSocket error'))
    })
    socket.on('close', () => {
      if (this.#pingTimer) clearInterval(this.#pingTimer)
      this.#pingTimer = undefined
      if (this.#socket === socket) this.#socket = undefined
      this.#scheduleReconnect()
    })
  }

  #sendSubscription(tokenIds: string[]): void {
    this.#socket?.send(JSON.stringify({ assets_ids: tokenIds, type: 'market' }))
  }

  #handleMessage(data: RawData): void {
    const text = rawDataToString(data)
    if (text === 'PONG') return
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch (error) {
      this.reportError(toError(error, 'Invalid Polymarket JSON frame'))
      return
    }
    for (const update of parseMarketMessage(payload, this.#books)) {
      this.tape(update.tokenId).push(update.point)
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer) return
    const delay = Math.min(1_000 * 2 ** this.#reconnectAttempt, MAX_RECONNECT_MS)
    this.#reconnectAttempt += 1
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      this.#connect()
    }, delay)
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface MarketUpdate {
  tokenId: string
  point: TapePoint
}

export function parseMarketMessage(
  payload: unknown,
  books: Map<string, BookState> = new Map(),
): MarketUpdate[] {
  if (Array.isArray(payload)) return payload.flatMap((value) => parseMarketMessage(value, books))
  if (!isRecord(payload)) return []
  const timestamp = numeric(payload.timestamp)
  if (timestamp === undefined) return []
  const t = normalizeEpochMs(timestamp)

  if (payload.event_type === 'book' && typeof payload.asset_id === 'string') {
    const bid = bestPrice(payload.bids, 'bid')
    const ask = bestPrice(payload.asks, 'ask')
    const state = { bid, ask }
    books.set(payload.asset_id, state)
    const point = pointFromBook(t, state)
    return point ? [{ tokenId: payload.asset_id, point }] : []
  }

  if (payload.event_type === 'price_change' && Array.isArray(payload.price_changes)) {
    return payload.price_changes.flatMap((value): MarketUpdate[] => {
      if (!isRecord(value) || typeof value.asset_id !== 'string') return []
      const state = books.get(value.asset_id) ?? {}
      const bid = numeric(value.best_bid)
      const ask = numeric(value.best_ask)
      if (bid !== undefined) state.bid = bid
      if (ask !== undefined) state.ask = ask
      books.set(value.asset_id, state)
      const point = pointFromBook(t, state)
      return point ? [{ tokenId: value.asset_id, point }] : []
    })
  }
  return []
}

function pointFromBook(t: number, state: BookState): TapePoint | undefined {
  if (state.bid === undefined || state.ask === undefined || state.ask < state.bid) return undefined
  return {
    t,
    mid: roundPointValue(((state.bid + state.ask) / 2) * 100),
    spread: roundPointValue((state.ask - state.bid) * 100),
  }
}

function bestPrice(value: unknown, side: 'bid' | 'ask'): number | undefined {
  if (!Array.isArray(value)) return undefined
  const prices = value.flatMap((level): number[] => {
    if (!isRecord(level)) return []
    const price = numeric(level.price)
    return price === undefined ? [] : [price]
  })
  if (prices.length === 0) return undefined
  return side === 'bid' ? Math.max(...prices) : Math.min(...prices)
}

function parseStringArray(value: unknown): string[] | undefined {
  let parsed = value
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return undefined
    }
  }
  return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : undefined
}

const STOP_WORDS = new Set(['will', 'what', 'when', 'with', 'this', 'that', 'from', 'price'])

function buildKeywords(topic: string, question: string): string[] {
  const words = `${topic} ${question}`.toLocaleLowerCase('en-US').match(/[a-z0-9]+/g) ?? []
  return [...new Set(words.filter((word) => word.length >= 4 && !STOP_WORDS.has(word)))].slice(0, 8)
}

function normalizeEpochMs(value: number): number {
  return value < 1_000_000_000_000 ? value * 1_000 : value
}

function roundPointValue(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function numeric(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

function toError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(fallback, { cause: value })
}
