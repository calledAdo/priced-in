import { randomUUID } from 'node:crypto'
import {
  CALL_WINDOW_MS,
  computeVerdict,
  raiseClaimSource,
  type CallAction,
  type CallCard,
  type CandidateMarket,
  type ClaimSource,
  type ImpactLine,
  type ServerMsg,
} from '@pricedin/shared'
import { groundingKey, groundExtractions, normalizeQuote } from '../extract/grounding.js'
import type { Extraction, Extractor, ExtractedAsset } from '../extract/types.js'
import type { MarketFeed } from '../markets/polymarket.js'
import type { RelatedTracker } from '../instruments/types.js'
import { hasClaimSignal } from '../extract/claim-signal.js'
import type { MarketRouter } from '../markets/router.js'
import type { SttProvider, TranscriptSegment } from '../speech/types.js'
import type { ClaimConfirmer, ClaimContext } from '../sources/types.js'
import {
  DEFAULT_CONFIDENCE_THRESHOLDS,
  evaluateQuoteConfidence,
  type ConfidenceThresholds,
} from '../speech/confidence.js'

const EXTRACTION_INTERVAL_MS = 2_000
const UPDATE_INTERVAL_MS = 1_000
const TRANSCRIPT_WINDOW_MS = 30_000
// 1-99, not 5-95: a claim against a 0.15% market is the clearest 'not priced in' case there is
// (live: "Fed will cut in December" vs a 0.15% cut market). Thin books are caught by the spread
// rule (ILLIQUID), not by price.
const MIN_SIGNAL_PRICE_PTS = 1
const MAX_SIGNAL_PRICE_PTS = 99
const MAX_CANDIDATES = 40
const MAX_ROUTES_IN_FLIGHT = 2

export type EventSink = (message: ServerMsg) => void
export type CandidateSearch = (topic: string) => Promise<CandidateMarket[]>
export type TimerHandle = ReturnType<typeof setInterval>

export interface SessionClock {
  now(): number
  setInterval(callback: () => void, intervalMs: number): TimerHandle
  clearInterval(handle: TimerHandle): void
  setTimeout(callback: () => void, delayMs: number): TimerHandle
  clearTimeout(handle: TimerHandle): void
}

export const systemClock: SessionClock = {
  now: () => Date.now(),
  setInterval: (callback, intervalMs) => setInterval(callback, intervalMs),
  clearInterval: (handle) => clearInterval(handle),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
}

export interface SessionStart {
  topic: string
  candidateTopic?: string
  broadcastDelayMs?: number
}

export interface CallActionRequest {
  callId: string
  action: CallAction
  idempotencyKey: string
  confirmed?: boolean
}

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface SessionDependencies {
  marketFeed: MarketFeed
  stt: SttProvider
  extractor: Extractor
  searchCandidates: CandidateSearch
  clock?: SessionClock
  sink: EventSink
  onCall?: (call: CallCard) => void
  onCallFinal?: (call: CallCard, broadcastDelayMs: number) => void
  onSourceUpgrade?: (call: CallCard) => void
  act?: (request: CallActionRequest) => CallReceipt | Promise<CallReceipt>
  relatedTracker?: RelatedTracker
  marketRouter?: MarketRouter
  confirmer?: ClaimConfirmer
  delayedConfirmer?: ClaimConfirmer
  initialClaimSource?: (quote: string, checkedAt: number) => ClaimSource | undefined
  presetId?: string
  mode?: ClaimContext['mode']
  reportError?: (error: Error) => void
  confidenceThresholds?: ConfidenceThresholds
  debug?: (message: string) => void
  statusDetail?: string
}

interface ActiveCall {
  call: CallCard
  impacts: ActiveImpact[]
}

interface ActiveImpact {
  extraction: Extraction
  market: CandidateMarket
}

export class Session {
  readonly #clock: SessionClock
  readonly #transcript: TranscriptSegment[] = []
  readonly #seenExtractions = new Set<string>()
  readonly #mutedMarkets = new Set<string>()
  readonly #activeCalls = new Map<string, ActiveCall>()
  readonly #candidateLastMatched = new Map<string, number>()
  #status: 'idle' | 'preparing' | 'listening' | 'stopped' | 'error' = 'idle'
  #sessionId: string | null = null
  #topic: string | null = null
  #candidates: CandidateMarket[] = []
  #broadcastDelayMs = 0
  #extractTimer: TimerHandle | undefined
  #updateTimer: TimerHandle | undefined
  readonly #sourceTimers = new Set<TimerHandle>()
  #extracting = false
  #relatedErrorLogged = false
  #sourceErrorLogged = false
  #routedUntil = Number.NEGATIVE_INFINITY
  #routesInFlight = 0
  #lastExtractionKey = ''
  #lastProposals: Awaited<ReturnType<Extractor['extract']>> = []
  #extractAgain = false

  constructor(private readonly dependencies: SessionDependencies) {
    this.#clock = dependencies.clock ?? systemClock
    dependencies.stt.on('segment', (segment) => this.#onSegment(segment))
  }

  async start(options: SessionStart): Promise<void> {
    if (this.#status !== 'idle') throw new Error(`Cannot start a session from ${this.#status}`)
    this.#sessionId = randomUUID()
    this.#topic = options.topic
    this.#broadcastDelayMs = options.broadcastDelayMs ?? 0
    this.#setStatus('preparing')

    try {
      const candidates = this.dependencies.presetId === 'open'
        ? []
        : await this.dependencies.searchCandidates(options.candidateTopic ?? options.topic)
      await this.dependencies.marketFeed.subscribe(
        candidates.map((candidate) => candidate.yesTokenId),
      )
      this.#candidates = candidates.filter((candidate) => {
        const mid = this.dependencies.marketFeed.tape(candidate.yesTokenId).latest()?.mid
        return mid === undefined || (mid >= MIN_SIGNAL_PRICE_PTS && mid <= MAX_SIGNAL_PRICE_PTS)
      })
      for (const candidate of this.#candidates) {
        this.#candidateLastMatched.set(candidate.marketId, 0)
      }
      await this.dependencies.stt.start()
      this.#setStatus('listening')
      // Speech heard while markets were still loading is routed now rather than dropped.
      this.#routeNewSegments()
      this.#extractTimer = this.#clock.setInterval(() => {
        void this.#runExtraction().catch((error: unknown) => {
          this.#emitError('EXTRACTION_FAILED', error)
        })
      }, EXTRACTION_INTERVAL_MS)
      this.#updateTimer = this.#clock.setInterval(() => this.#tickCalls(), UPDATE_INTERVAL_MS)
    } catch (error) {
      try {
        await this.#cleanup()
      } catch (cleanupError) {
        this.#emitError('SESSION_CLEANUP_FAILED', cleanupError)
      }
      this.#status = 'error'
      this.dependencies.sink({
        type: 'session.state',
        sessionId: this.#sessionId,
        status: 'error',
        topic: this.#topic,
        candidateCount: this.#candidates.length,
        detail: errorMessage(error),
      })
    }
  }

  async stop(): Promise<void> {
    await this.#cleanup()
    this.#setStatus('stopped')
  }

  async #cleanup(): Promise<void> {
    if (this.#extractTimer) this.#clock.clearInterval(this.#extractTimer)
    if (this.#updateTimer) this.#clock.clearInterval(this.#updateTimer)
    for (const timer of this.#sourceTimers) this.#clock.clearTimeout(timer)
    this.#sourceTimers.clear()
    this.#extractTimer = undefined
    this.#updateTimer = undefined
    try {
      await this.dependencies.stt.stop()
    } finally {
      try {
        this.dependencies.marketFeed.close()
      } finally {
        try {
          this.dependencies.relatedTracker?.close()
        } catch (error) {
          this.#reportRelatedFailure(error)
        }
      }
    }
  }

  pushAudio(pcm: Buffer): void {
    if (this.#status === 'listening') this.dependencies.stt.pushAudio(pcm)
  }

  muteMarket(marketId: string): void {
    this.#mutedMarkets.add(marketId)
  }

  async act(request: CallActionRequest): Promise<CallReceipt> {
    if (!this.dependencies.act) {
      return {
        type: 'call.receipt',
        callId: request.callId,
        idempotencyKey: request.idempotencyKey,
        status: 'rejected',
        detail: 'Actions are unavailable',
      }
    }
    return this.dependencies.act(request)
  }

  #onSegment(segment: TranscriptSegment): void {
    if (this.#status !== 'preparing' && this.#status !== 'listening') return
    this.dependencies.sink({ type: 'transcript', text: segment.text, isFinal: segment.isFinal })
    if (!segment.isFinal) return
    this.#transcript.push({ ...segment })
    const keepFrom = this.#clock.now() - TRANSCRIPT_WINDOW_MS
    while (this.#transcript[0] && this.#transcript[0].endMs < keepFrom) this.#transcript.shift()
    // Route each final segment as soon as it arrives instead of waiting for the next extraction tick
    // behind earlier routing calls (live test: that serialisation cost ~5 s per claim).
    this.#routeNewSegments()
  }

  #routeNewSegments(): void {
    if (!this.dependencies.marketRouter || this.#status !== 'listening') return
    if (this.#routesInFlight >= MAX_ROUTES_IN_FLIGHT) return
    const firstNew = this.#transcript.findIndex((segment) => segment.endMs > this.#routedUntil)
    if (firstNew < 0) return
    const segments = this.#transcript.slice(Math.max(0, firstNew - 1))
    this.#routedUntil = this.#transcript.at(-1)!.endMs
    this.#routesInFlight += 1
    void this.#topUpCandidates(segments)
      .then((added) => {
        if (added) this.#requestExtraction()
      })
      .finally(() => {
        this.#routesInFlight -= 1
        this.#routeNewSegments()
      })
  }

  #requestExtraction(): void {
    if (this.#extracting) {
      this.#extractAgain = true
      return
    }
    void this.#runExtraction().catch((error: unknown) => this.#emitError('EXTRACTION_FAILED', error))
  }

  async #runExtraction(): Promise<void> {
    if (this.#status !== 'listening' || this.#extracting) return
    const now = this.#clock.now()
    const recent = this.#transcript.filter((segment) => segment.endMs >= now - TRANSCRIPT_WINDOW_MS)
    if (recent.length === 0) return
    this.#extracting = true
    try {
      const windowText = recent.map((segment) => segment.text).join(' ')
      if (this.#candidates.length === 0) return
      // Re-asking the model about an unchanged window and market set only repeats its last answer,
      // so reuse it; the rest of the pipeline still re-runs (a call held back for lack of a price retries).
      const extractionKey = `${windowText}|${this.#candidates.map(({ marketId }) => marketId).join(',')}`
      const proposed = extractionKey === this.#lastExtractionKey
        ? this.#lastProposals
        : await this.dependencies.extractor.extract(windowText, this.#candidates)
      this.#lastExtractionKey = extractionKey
      this.#lastProposals = proposed
      for (const bundle of extractionBundles(proposed, this.#candidates, this.#mutedMarkets)) {
        const extraction = bundle.find((candidate) => groundExtractions(
          windowText,
          this.#candidates,
          [candidate],
          new Set(this.#seenExtractions),
        ).length > 0)
        if (!extraction) continue
        const confidence = evaluateQuoteConfidence(
          extraction.quote,
          recent,
          this.dependencies.confidenceThresholds ?? DEFAULT_CONFIDENCE_THRESHOLDS,
        )
        if (!confidence.accepted) {
          const debug = this.dependencies.debug ?? console.debug
          debug(
            `Dropped low-confidence call quote: ${confidence.reason ?? 'confidence gate failed'}`,
          )
          continue
        }
        const market = this.#candidates.find((candidate) => candidate.marketId === extraction.marketId)
        if (!market || !this.#sessionId) continue
        this.#candidateLastMatched.set(market.marketId, now)
        const saidAt = findSaidAt(recent, extraction.quote) ?? recent.at(-1)!.endMs
        const windowEndsAt = saidAt + CALL_WINDOW_MS
        const snapshot = computeVerdict({
          points: this.dependencies.marketFeed.tape(market.yesTokenId).points(),
          saidAt,
          now,
          expectedDirection: extraction.expectedDirection,
          broadcastDelayMs: this.#broadcastDelayMs,
          windowEndsAt,
        })
        if (!snapshot) continue

        const call: CallCard = {
          callId: randomUUID(),
          sessionId: this.#sessionId,
          saidAt,
          quote: extraction.quote,
          event: extraction.event.slice(0, 80),
          expectedDirection: extraction.expectedDirection,
          market: {
            marketId: market.marketId,
            question: market.question,
            yesTokenId: market.yesTokenId,
            ...(market.resolution ? { resolution: market.resolution } : {}),
          },
          windowEndsAt,
          snapshot,
          impact: extractionImpact(extraction),
        }
        const impactCandidates = bundle
          .filter((candidate) => candidate !== extraction)
          .flatMap((candidate): ActiveImpact[] => {
            const affectedMarket = this.#candidates.find(({ marketId }) => marketId === candidate.marketId)
            return affectedMarket ? [{ extraction: candidate, market: affectedMarket }] : []
          })
          .slice(0, 4)
        const impacts = this.#impactSnapshots(impactCandidates, saidAt, windowEndsAt, now)
        if (impacts.length > 0) call.impacts = impacts
        const initialClaimSource = this.dependencies.initialClaimSource?.(call.quote, this.#clock.now())
        if (initialClaimSource) call.claimSource = initialClaimSource
        const relatedAttachment = this.#attachRelated(call, now, extraction.assets)
        if (this.dependencies.mode === 'replay') await relatedAttachment
        this.#activeCalls.set(call.callId, { call, impacts: impactCandidates })
        for (const accepted of bundle) {
          this.#seenExtractions.add(groundingKey(accepted.quote, accepted.marketId))
          this.#candidateLastMatched.set(accepted.marketId, now)
        }
        this.dependencies.onCall?.(call)
        this.dependencies.sink({ type: 'call.new', call })
        const claimContext: ClaimContext = {
          text: windowText,
          quote: call.quote,
          saidAt: call.saidAt,
          ...(this.dependencies.presetId ? { presetId: this.dependencies.presetId } : {}),
          marketQuestion: call.market.question,
          mode: this.dependencies.mode ?? 'live',
        }
        this.#startConfirmation(call, claimContext)
      }
    } finally {
      this.#extracting = false
      if (this.#extractAgain) {
        this.#extractAgain = false
        this.#requestExtraction()
      }
    }
  }

  #tickCalls(): void {
    const now = this.#clock.now()
    for (const [callId, active] of this.#activeCalls) {
      const snapshot = computeVerdict({
        points: this.dependencies.marketFeed.tape(active.call.market.yesTokenId).points(),
        saidAt: active.call.saidAt,
        now,
        expectedDirection: active.call.expectedDirection,
        broadcastDelayMs: this.#broadcastDelayMs,
        windowEndsAt: active.call.windowEndsAt,
      })
      if (!snapshot) continue
      active.call.snapshot = snapshot
      const related = this.#relatedSnapshot(callId, snapshot, now)
      if (related) active.call.related = related
      const impacts = this.#impactSnapshots(
        active.impacts,
        active.call.saidAt,
        active.call.windowEndsAt,
        now,
      )
      if (impacts.length > 0) active.call.impacts = impacts
      this.dependencies.sink({
        type: 'call.update',
        callId,
        snapshot,
        related,
        ...(impacts.length > 0 ? { impacts } : {}),
      })
      if (snapshot.final) {
        this.dependencies.onCallFinal?.(active.call, this.#broadcastDelayMs)
        this.#activeCalls.delete(callId)
      }
    }
  }

  #setStatus(status: 'preparing' | 'listening' | 'stopped'): void {
    this.#status = status
    const detail = this.dependencies.statusDetail
      ?? (this.dependencies.presetId === 'open' && this.dependencies.marketRouter?.mode === 'keyword'
        ? 'auto-match: keyword mode'
        : undefined)
    this.dependencies.sink({
      type: 'session.state',
      sessionId: this.#sessionId,
      status,
      topic: this.#topic,
      candidateCount: this.#candidates.length,
      ...(detail ? { detail } : {}),
    })
  }

  /**
   * Route only the newly heard segments (plus the one before, for sentences split across segments).
   * Re-sending the whole 30 s window every tick made each AI call slower and re-routed old claims.
   */
  /** Returns true when new candidate markets were added. */
  async #topUpCandidates(segments: readonly TranscriptSegment[]): Promise<boolean> {
    const router = this.dependencies.marketRouter
    if (!router) return false
    const windowText = segments.map((segment) => segment.text).join(' ')
    // With an AI router the model decides what is a claim (a non-claim answer is fast); the keyword
    // gate is only for keyword mode, where it is the sole filter. Skip tiny fragments either way.
    const worthRouting = router.mode === 'ai'
      ? windowText.split(/\s+/).filter(Boolean).length >= 6
      : hasClaimSignal(windowText)
    if (!worthRouting) return false
    try {
      const routed = await router.route(windowText)
      this.dependencies.relatedTracker?.setRoutedAssets?.(routed.assets)
      const fresh = routed.candidates.filter(
        (candidate) => !this.#candidates.some(({ marketId }) => marketId === candidate.marketId),
      )
      if (fresh.length === 0) return false
      // Wait for the (time-bounded) 24 h history warm-up so the very claim that triggered routing
      // is scored against a real tape, not an empty one; a failed warm-up is reported by the feed.
      await this.dependencies.marketFeed
        .subscribe(fresh.map(({ yesTokenId }) => yesTokenId))
        .catch((error: unknown) => this.#reportRoutingFailure(error))
      const additions = fresh.filter((candidate) => {
        const mid = this.dependencies.marketFeed.tape(candidate.yesTokenId).latest()?.mid
        return mid !== undefined && mid >= MIN_SIGNAL_PRICE_PTS && mid <= MAX_SIGNAL_PRICE_PTS
      })
      const addedAt = this.#clock.now()
      for (const candidate of additions) {
        this.#candidates.push(candidate)
        this.#candidateLastMatched.set(candidate.marketId, addedAt)
      }
      while (this.#candidates.length > MAX_CANDIDATES) {
        const evicted = this.#candidates.reduce((oldest, candidate) => {
          const candidateTime = this.#candidateLastMatched.get(candidate.marketId) ?? 0
          const oldestTime = this.#candidateLastMatched.get(oldest.marketId) ?? 0
          return candidateTime < oldestTime ? candidate : oldest
        })
        this.#candidates = this.#candidates.filter(({ marketId }) => marketId !== evicted.marketId)
        this.#candidateLastMatched.delete(evicted.marketId)
      }
      this.#setStatus('listening')
      return additions.length > 0
    } catch (error) {
      this.#reportRoutingFailure(error)
      return false
    }
  }

  #reportRoutingFailure(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error(String(error))
    const report = this.dependencies.reportError ?? console.error
    report(new Error(`Market routing failed: ${normalized.message}`, { cause: normalized }))
  }

  #emitError(code: string, error: unknown): void {
    this.dependencies.sink({ type: 'error', code, message: errorMessage(error) })
  }

  #impactSnapshots(
    impacts: readonly ActiveImpact[],
    saidAt: number,
    windowEndsAt: number,
    now: number,
  ): ImpactLine[] {
    return impacts.flatMap(({ extraction, market }): ImpactLine[] => {
      const snapshot = computeVerdict({
        points: this.dependencies.marketFeed.tape(market.yesTokenId).points(),
        saidAt,
        now,
        expectedDirection: extraction.expectedDirection,
        broadcastDelayMs: this.#broadcastDelayMs,
        windowEndsAt,
      })
      if (!snapshot) return []
      return [{
        marketId: market.marketId,
        question: market.question,
        yesTokenId: market.yesTokenId,
        label: impactLabel(market.question),
        impact: extractionImpact(extraction),
        relation: extraction.relation ?? 'direct',
        reason: (extraction.reason ?? 'Direct market match').slice(0, 100),
        snapshot,
      }]
    }).sort((left, right) => Math.abs(right.impact) - Math.abs(left.impact)).slice(0, 4)
  }

  async #attachRelated(
    call: CallCard,
    now: number,
    assets: readonly ExtractedAsset[] | undefined,
  ): Promise<void> {
    const tracker = this.dependencies.relatedTracker
    if (!tracker) return
    let attached: Promise<void>
    try {
      attached = tracker.attach(call, assets)
    } catch (error) {
      this.#reportRelatedFailure(error)
      return
    }
    const ready = attached.then(
      () => true,
      (error: unknown) => {
        this.#reportRelatedFailure(error)
        return false
      },
    )
    try {
      // Registration happens before a tracker's network warm-up awaits. Use cached data now and
      // let the regular call tick add anything still loading.
      const related = tracker.snapshot(call.callId, call.snapshot, now)
      if (related) call.related = related
    } catch (error) {
      this.#reportRelatedFailure(error)
    }
    if (await ready) {
      try {
        const warmed = tracker.snapshot(call.callId, call.snapshot, this.#clock.now())
        if (warmed) call.related = warmed
      } catch (error) {
        this.#reportRelatedFailure(error)
      }
    }
  }

  #relatedSnapshot(
    callId: string,
    primary: CallCard['snapshot'],
    now: number,
  ): CallCard['related'] {
    try {
      return this.dependencies.relatedTracker?.snapshot(callId, primary, now)
    } catch (error) {
      this.#reportRelatedFailure(error)
      return undefined
    }
  }

  #reportRelatedFailure(error: unknown): void {
    if (this.#relatedErrorLogged) return
    this.#relatedErrorLogged = true
    const normalized = error instanceof Error ? error : new Error(String(error))
    const report = this.dependencies.reportError ?? console.error
    report(normalized)
  }

  #startConfirmation(call: CallCard, context: ClaimContext): void {
    if (this.dependencies.confirmer) {
      void this.#confirmCall(call, context, this.dependencies.confirmer)
    }
    const delayedConfirmer = this.dependencies.delayedConfirmer
    if (!delayedConfirmer) return
    for (const delayMs of [5 * 60_000, 30 * 60_000]) {
      const timer = this.#clock.setTimeout(() => {
        this.#sourceTimers.delete(timer)
        void this.#confirmCall(call, context, delayedConfirmer)
      }, delayMs)
      this.#sourceTimers.add(timer)
    }
  }

  async #confirmCall(call: CallCard, context: ClaimContext, confirmer: ClaimConfirmer): Promise<void> {
    try {
      const confirmed = await confirmer.confirm(context)
      const raised = raiseClaimSource(call.claimSource, confirmed)
      if (!raised || raised === call.claimSource) return
      call.claimSource = raised
      this.dependencies.sink({ type: 'call.source', callId: call.callId, claimSource: raised })
      this.dependencies.onSourceUpgrade?.(call)
    } catch (error) {
      if (this.#sourceErrorLogged) return
      this.#sourceErrorLogged = true
      const normalized = error instanceof Error ? error : new Error(String(error))
      const report = this.dependencies.reportError ?? console.error
      report(new Error(`Claim confirmation failed: ${normalized.message}`, { cause: normalized }))
    }
  }
}

export function findSaidAt(
  segments: readonly TranscriptSegment[],
  quote: string,
): number | undefined {
  const normalizedQuote = normalizeQuote(quote)
  if (!normalizedQuote) return undefined
  const normalizedSegments = segments.map((segment) => normalizeQuote(segment.text))
  const joined = normalizedSegments.join(' ')
  const matchStart = joined.lastIndexOf(normalizedQuote)
  if (matchStart < 0) return undefined
  const matchEnd = matchStart + normalizedQuote.length
  let offset = 0
  for (let index = 0; index < segments.length; index += 1) {
    offset += normalizedSegments[index]!.length
    if (matchEnd <= offset) return segments[index]!.endMs
    offset += 1
  }
  return undefined
}

function extractionBundles(
  proposed: readonly Extraction[],
  candidates: readonly CandidateMarket[],
  mutedMarkets: ReadonlySet<string>,
): Extraction[][] {
  const candidateIds = new Set(candidates.map(({ marketId }) => marketId))
  const grouped = new Map<string, Extraction[]>()
  for (const extraction of proposed) {
    const impact = extractionImpact(extraction)
    if (
      Math.abs(impact) < 0.3
      || !candidateIds.has(extraction.marketId)
      || mutedMarkets.has(extraction.marketId)
    ) continue
    const quoteKey = normalizeQuote(extraction.quote)
    if (!quoteKey) continue
    // Older replay extractors predate impact maps and may emit several equally scored calls for
    // one quote. Keep their established one-card-per-market behavior until those fixtures migrate.
    const key = extraction.impact === undefined
      ? `${quoteKey}\u0000${extraction.marketId}`
      : quoteKey
    const group = grouped.get(key) ?? []
    if (!group.some(({ marketId }) => marketId === extraction.marketId)) group.push(extraction)
    grouped.set(key, group)
  }
  return [...grouped.values()].map((group) => group.sort(
    (left, right) => Math.abs(extractionImpact(right)) - Math.abs(extractionImpact(left))
      || right.materiality - left.materiality,
  ))
}

function extractionImpact(extraction: Extraction): number {
  const sign = extraction.expectedDirection === 'up' ? 1 : -1
  if (extraction.impact === undefined) return sign
  if (!Number.isFinite(extraction.impact)) return 0
  const magnitude = extraction.relation === 'direct'
    ? 1
    : Math.min(1, Math.abs(extraction.impact))
  return sign * magnitude
}

function impactLabel(question: string): string {
  const withoutQuestion = question
    .replace(/^will\s+/i, '')
    .replace(/\?$/u, '')
    .trim()
  if (withoutQuestion.length <= 28) return withoutQuestion
  const shortened = withoutQuestion.slice(0, 28)
  const wordBoundary = shortened.lastIndexOf(' ')
  return (wordBoundary >= 16 ? shortened.slice(0, wordBoundary) : shortened).trim()
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
