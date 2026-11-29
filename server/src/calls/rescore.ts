import type { CallCard, MarketResolution, Verdict } from '@pricedin/shared'
import { extractResolution } from '../sources/resolution.js'
import {
  type CallStore,
  type RescoreJob,
  type RescoreJobKind,
  type RescoreResult,
  type ScoreRecord,
  type ScoreStatus,
} from './store.js'

const FIVE_MINUTES_MS = 5 * 60_000
const ONE_HOUR_MS = 60 * 60_000
const RESOLUTION_POLL_MS = 10 * 60_000
const RETRY_MS = 60_000
const GAMMA_MARKET_URL = 'https://gamma-api.polymarket.com/markets'

export interface MarketSnapshot {
  closed: boolean
  yesPricePts: number
  resolution?: MarketResolution
}

export interface MarketStatusProvider {
  getMarket(marketId: string): Promise<MarketSnapshot>
}

export interface RescoreClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>
  clearTimeout(handle: ReturnType<typeof setTimeout>): void
}

export const systemRescoreClock: RescoreClock = {
  now: Date.now,
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
}

export interface ScoreInput {
  acted: boolean
  skipped: boolean
  expectedDirection: 'up' | 'down'
  priceAtQuote: number
  priceNow: number
  noisePts: number
  finalVerdict: Verdict
}

export interface ScoreOutcome {
  status: ScoreStatus
  points: number
  signedMovePts: number
}

/**
 * A correct call must move in the expected direction by at least max(2 points, 2x noise).
 * Acting earns +3, while failing to act is a zero-point miss. A skip on an already
 * PRICED_IN call earns +1 for discipline. An acted call that moves the wrong way loses 2.
 */
export function scoreCall(input: ScoreInput): ScoreOutcome {
  const rawMove = input.priceNow - input.priceAtQuote
  const signedMovePts = input.expectedDirection === 'up' ? rawMove : -rawMove
  const threshold = Math.max(2, 2 * input.noisePts)

  if (input.skipped && input.finalVerdict === 'PRICED_IN') {
    return { status: 'disciplined', points: 1, signedMovePts }
  }
  if (input.acted && signedMovePts < 0) {
    return { status: 'wrong', points: -2, signedMovePts }
  }
  if (signedMovePts >= threshold) {
    return {
      status: input.acted ? 'calledIt' : 'missed',
      points: input.acted ? 3 : 0,
      signedMovePts,
    }
  }
  return { status: 'missed', points: 0, signedMovePts }
}

export class GammaMarketStatusProvider implements MarketStatusProvider {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async getMarket(marketId: string): Promise<MarketSnapshot> {
    const response = await this.fetchImpl(`${GAMMA_MARKET_URL}/${encodeURIComponent(marketId)}`)
    if (!response.ok) throw new Error(`Gamma market lookup failed with HTTP ${response.status}`)
    return parseGammaMarketSnapshot(await response.json())
  }
}

export interface RescoreSchedulerOptions {
  store: CallStore
  marketStatus?: MarketStatusProvider
  clock?: RescoreClock
  onResult?: (
    call: CallCard,
    result: RescoreResult,
    scores: readonly ScoreRecord[],
  ) => void | Promise<void>
  onResolutionChange?: (
    callId: string,
    resolution: MarketResolution,
  ) => void | Promise<void>
  reportError?: (error: Error) => void
}

export class RescoreScheduler {
  readonly #marketStatus: MarketStatusProvider
  readonly #clock: RescoreClock
  readonly #reportError: (error: Error) => void
  #timer: ReturnType<typeof setTimeout> | undefined
  #started = false
  #running = false

  constructor(private readonly options: RescoreSchedulerOptions) {
    this.#marketStatus = options.marketStatus ?? new GammaMarketStatusProvider()
    this.#clock = options.clock ?? systemRescoreClock
    this.#reportError = options.reportError ?? ((error) => console.error(error.message))
  }

  schedule(call: CallCard): void {
    this.options.store.upsertRescoreJob({
      callId: call.callId,
      kind: 'five_min',
      dueAt: call.saidAt + FIVE_MINUTES_MS,
    })
    this.options.store.upsertRescoreJob({
      callId: call.callId,
      kind: 'one_hour',
      dueAt: call.saidAt + ONE_HOUR_MS,
    })
    this.options.store.upsertRescoreJob({
      callId: call.callId,
      kind: 'resolution',
      dueAt: Math.max(this.#clock.now(), call.saidAt) + RESOLUTION_POLL_MS,
    })
    this.#arm()
  }

  start(): void {
    if (this.#started) return
    this.#started = true
    this.#arm()
  }

  stop(): void {
    this.#started = false
    if (this.#timer) this.#clock.clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #arm(): void {
    if (!this.#started || this.#running) return
    if (this.#timer) this.#clock.clearTimeout(this.#timer)
    this.#timer = undefined
    const next = this.options.store.listPendingRescoreJobs()[0]
    if (!next) return
    const delay = Math.max(0, next.dueAt - this.#clock.now())
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = undefined
      void this.#drainDue()
    }, delay)
  }

  async #drainDue(): Promise<void> {
    if (!this.#started || this.#running) return
    this.#running = true
    try {
      const now = this.#clock.now()
      const due = this.options.store
        .listPendingRescoreJobs()
        .filter((job) => job.dueAt <= now)
      for (const job of due) await this.#runJob(job)
    } finally {
      this.#running = false
      this.#arm()
    }
  }

  async #runJob(job: RescoreJob): Promise<void> {
    const call = this.options.store.getCall(job.callId)
    if (!call) {
      this.options.store.completeRescoreJob(job.callId, job.kind)
      return
    }

    try {
      const market = await this.#marketStatus.getMarket(call.market.marketId)
      if (
        market.resolution &&
        market.resolution.status !== call.market.resolution?.status
      ) {
        await this.options.onResolutionChange?.(call.callId, market.resolution)
        this.options.store.saveCall({
          ...call,
          market: { ...call.market, resolution: market.resolution },
        })
      }
      if (job.kind === 'resolution' && !market.closed) {
        this.options.store.retryRescoreJob(
          job.callId,
          job.kind,
          this.#clock.now() + RESOLUTION_POLL_MS,
        )
        return
      }

      const result = buildResult(call, job.kind, market, this.#clock.now())
      this.options.store.saveRescoreResult(result)
      this.options.store.completeRescoreJob(job.callId, job.kind)

      if (job.kind !== 'five_min') {
        const scores = this.#scoreActors(call, result)
        await this.options.onResult?.(call, result, scores)
      }
    } catch (error) {
      this.#reportError(toError(error, `Rescore ${job.kind} failed for ${job.callId}`))
      this.options.store.retryRescoreJob(job.callId, job.kind, this.#clock.now() + RETRY_MS)
    }
  }

  #scoreActors(call: CallCard, result: RescoreResult): ScoreRecord[] {
    const scores: ScoreRecord[] = []
    for (const chat of this.options.store.listActiveTelegramChats()) {
      const wearerActed = this.options.store.hasSuccessfulPaperAction(call.callId)
      const wearerSkipped = this.options.store.hasSuccessfulSkipAction(call.callId)
      scores.push(
        this.#saveActorScore(call, result, {
          chatId: chat.chatId,
          actorId: `wearer:${chat.deviceToken}`,
          displayName: 'You',
          acted: wearerActed,
          skipped: wearerSkipped,
        }),
      )

      for (const stance of this.options.store.listTelegramStances(call.callId, chat.chatId)) {
        scores.push(
          this.#saveActorScore(call, result, {
            chatId: chat.chatId,
            actorId: `telegram:${stance.userId}`,
            displayName: stance.displayName,
            acted: stance.stance === 'called',
            skipped: stance.stance === 'skip',
          }),
        )
      }
    }
    return scores
  }

  #saveActorScore(
    call: CallCard,
    result: RescoreResult,
    actor: {
      chatId: string
      actorId: string
      displayName: string
      acted: boolean
      skipped: boolean
    },
  ): ScoreRecord {
    const outcome = scoreCall({
      acted: actor.acted,
      skipped: actor.skipped,
      expectedDirection: call.expectedDirection,
      priceAtQuote: call.snapshot.priceAtQuote,
      priceNow: result.pricePts,
      noisePts: call.snapshot.noisePts,
      finalVerdict: call.snapshot.verdict,
    })
    const score: ScoreRecord = {
      callId: call.callId,
      chatId: actor.chatId,
      actorId: actor.actorId,
      displayName: actor.displayName,
      status: outcome.status,
      points: outcome.points,
      movePts: round1(outcome.signedMovePts),
      horizon: result.kind,
      createdAt: result.evaluatedAt,
    }
    this.options.store.saveScore(score)
    return score
  }
}

function buildResult(
  call: CallCard,
  kind: RescoreJobKind,
  market: MarketSnapshot,
  evaluatedAt: number,
): RescoreResult {
  return {
    callId: call.callId,
    kind,
    evaluatedAt,
    pricePts: round1(market.yesPricePts),
    movePts: round1(market.yesPricePts - call.snapshot.priceAtQuote),
    noisePts: call.snapshot.noisePts,
    marketClosed: market.closed,
  }
}

export function parseGammaMarketSnapshot(payload: unknown): MarketSnapshot {
  if (!isRecord(payload)) throw new Error('Gamma market returned an unexpected response shape')
  const outcomes = parseStringArray(payload.outcomes)
  const prices = parseNumberArray(payload.outcomePrices)
  const yesIndex = outcomes?.findIndex((outcome) => outcome.toLowerCase() === 'yes') ?? -1
  const yesProbability = yesIndex >= 0 ? prices?.[yesIndex] : undefined
  if (yesProbability === undefined || yesProbability < 0 || yesProbability > 1) {
    throw new Error('Gamma market did not include a valid YES outcome price')
  }
  const resolution = extractResolution(payload)
  return {
    closed: payload.closed === true,
    yesPricePts: round1(yesProbability * 100),
    ...(resolution ? { resolution } : {}),
  }
}

function parseStringArray(value: unknown): string[] | undefined {
  const parsed = parseJsonArray(value)
  return parsed?.every((entry) => typeof entry === 'string') ? parsed : undefined
}

function parseNumberArray(value: unknown): number[] | undefined {
  const parsed = parseJsonArray(value)
  if (!parsed) return undefined
  const values = parsed.map((entry) =>
    typeof entry === 'number' ? entry : typeof entry === 'string' ? Number(entry) : Number.NaN,
  )
  return values.every(Number.isFinite) ? values : undefined
}

function parseJsonArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function toError(value: unknown, message: string): Error {
  return value instanceof Error ? value : new Error(message, { cause: value })
}
