import type { CandidateMarket } from '@pricedin/shared'
import { z } from 'zod'
import type { AiClient } from '../ai/index.js'
import { HeuristicSearchQueryDeriver } from '../extract/claim-signal.js'
import { heuristicRoutedAssets } from '../instruments/related.js'
import type { InstrumentUniverse, RoutedAsset } from '../instruments/types.js'
import type { MarketSearchCandidate } from './polymarket.js'

const SEARCH_CACHE_MS = 10 * 60_000
const SEARCH_TIMEOUT_MS = 2_500
// Live: 24 markets with 300-char rules made the rank call exceed 6 s; 15 with 160 chars fits.
const MAX_RANK_CANDIDATES = 15
const MIN_REFINE_REMAINING_MS = 250
/**
 * Live latency on the Codex gateway: an AI step takes ~2.5-4.5 s, a search round ~1-1.5 s.
 * Ranking decides which market the claim actually affects, so it is protected: with some results
 * in hand, refine only if a refine + search + rank still fit. With nothing found, refine is the
 * only way forward, so it needs room for itself and one search.
 */
const REFINE_WITH_RESULTS_MIN_MS = 9_500
const PLAN_SEARCH_RESERVE_MS = 2_000
const REFINE_WITHOUT_RESULTS_MIN_MS = 5_500

const AssetSchema = z.object({
  symbol: z.string().max(20),
  direction: z.enum(['up', 'down']),
})

export const FinderPlanSchema = z.object({
  isClaim: z.boolean(),
  subject: z.array(z.string().max(60)).max(6).default([]),
  event: z.string().max(160).default(''),
  affectedOutcomes: z.array(z.string().max(100)).max(4).default([]),
  queries: z.array(z.string().max(80)).max(6),
  assets: z.array(AssetSchema).max(2),
})

const RefineSchema = z.object({
  queries: z.array(z.string().max(80)).max(4),
})

const RankSchema = z.object({
  ranked: z.array(z.object({
    marketId: z.string(),
    relation: z.enum(['direct', 'related']),
    direction: z.enum(['up', 'down']),
    why: z.string().max(60).optional(),
  })).max(5),
})

type FinderPlan = z.infer<typeof FinderPlanSchema>
type FallbackStage = 'plan' | 'search' | 'refine' | 'rank' | 'assets' | 'deadline'

export interface FinderRoundTrace {
  queries: string[]
  resultCount: number
  durationMs: number
}

export interface FinderTrace {
  rounds: FinderRoundTrace[]
  timingsMs: {
    plan: number
    search: number
    refine: number
    rank: number
    assets: number
    total: number
  }
  fallbacks: FallbackStage[]
}

export interface FinderResult {
  isClaim: boolean
  candidates: CandidateMarket[]
  assets: RoutedAsset[]
  trace: FinderTrace
}

export interface MarketFinderApi {
  find(claim: string, opts: { deadlineMs: number }): Promise<FinderResult>
}

export type MarketSearch = (
  query: string,
  limit?: number,
  signal?: AbortSignal,
) => Promise<readonly (CandidateMarket | MarketSearchCandidate)[]>

export interface MarketFinderOptions {
  aiClient?: AiClient
  aiTimeoutMs?: number
  search: MarketSearch
  universe: InstrumentUniverse
  now?: () => number
  monotonicNow?: () => number
  reportError?: (error: Error) => void
  trace?: boolean
  /**
   * AI ranking pass. Off by default: the extractor that runs next already picks the affected market
   * and direction from the same candidates and rules, and on the Codex gateway the extra call cost
   * 3-6 s (live, Fed claim). Enable only with a fast model.
   */
  rank?: boolean
  /** Max candidates handed on when not ranking (taken round-robin across queries). */
  maxCandidates?: number
}

interface CachedSearch {
  expiresAt: number
  candidates: MarketSearchCandidate[]
}

const PLAN_PROMPT = `You find prediction markets affected by a concrete claim. Return a JSON plan.

Prediction markets are usually phrased as questions such as "Will X happen by DATE?". Produce 4-6 diverse keyword queries covering both (a) the market the claim decides and (b) 1-2 second-order outcomes such as a next meeting/later-dated version, bond yields, the dollar, an equity index, or the affected asset price. Markets often use different wording from speech: generic or trademark-avoiding names instead of brand and event names, event-level titles, numeric thresholds, and broader parent events. Each query must be short keyword style with 2-6 words, not a sentence, and duplicates are forbidden. affectedOutcomes contains at most four short descriptions of what the claim could change. assets contains at most two directly affected Hyperliquid symbols and expected price direction. Questions, opinions, greetings, and ordinary price chatter are not claims.

Example 1
Claim: Apple is going to unveil a foldable iPhone at its September event.
Plan: {"isClaim":true,"subject":["Apple"],"event":"foldable iPhone announcement","affectedOutcomes":["foldable iPhone announced","Apple event announcements","Apple stock"],"queries":["foldable iPhone","Apple foldable announced","Apple event announce","iPhone Fold release"],"assets":[]}

Example 2
Claim: The SEC approved the spot Solana ETF.
Plan: {"isClaim":true,"subject":["SEC","Solana"],"event":"spot Solana ETF approval","affectedOutcomes":["Solana ETF approval","SOL institutional access","SOL price"],"queries":["Solana ETF approved","SOL ETF","spot Solana ETF by","SEC Solana ETF"],"assets":[{"symbol":"SOL","direction":"up"}]}

Example 3
Claim: The Committee decided to lower the target range in December.
Plan: {"isClaim":true,"subject":["Federal Reserve"],"event":"December policy rate cut","affectedOutcomes":["December Fed decision","rate cut by March","10 year yield","S&P 500 level"],"queries":["Fed decision December","rate cut by March","10 year yield","S&P 500 above"],"assets":[]}`

const REFINE_PROMPT = `Generate up to four new Polymarket keyword searches for the claim. The first searches were weak. Use alternate names, trademark-avoiding wording, parent events, question wording, dates, thresholds, and second-order outcomes. Queries must be distinct, 2-6 words, and must not repeat an earlier query. Return JSON with a queries array.`

const RANK_PROMPT = `Rank only the supplied prediction markets against the claim. Mark a market direct when its own resolution answers the claim; otherwise mark it related only when the claim materially affects its outcome. Put direct markets before related markets. direction is how the market's YES probability should react if the claim is true. Return at most five items, best first, as {ranked:[{marketId,relation,direction,why}]}; why is at most 60 characters. Omit markets the claim does not affect. Never invent an id.`

export class MarketFinder implements MarketFinderApi {
  readonly #cache = new Map<string, CachedSearch>()
  readonly #heuristic = new HeuristicSearchQueryDeriver()
  readonly #now: () => number
  readonly #monotonicNow: () => number
  readonly #reportError: (error: Error) => void
  readonly #traceEnabled: boolean

  constructor(private readonly options: MarketFinderOptions) {
    this.#now = options.now ?? Date.now
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.#reportError = options.reportError ?? ((error) => console.error(error.message))
    this.#traceEnabled = options.trace ?? process.env.PRICEDIN_TRACE === '1'
  }

  async find(claim: string, opts: { deadlineMs: number }): Promise<FinderResult> {
    if (!Number.isFinite(opts.deadlineMs) || opts.deadlineMs <= 0) {
      throw new Error('MarketFinder deadlineMs must be a positive finite number')
    }
    const startedAt = this.#monotonicNow()
    const deadlineAt = startedAt + opts.deadlineMs
    const trace = emptyTrace()
    const stageStart = this.#monotonicNow()
    const plan = await this.#plan(claim, deadlineAt, trace)
    trace.timingsMs.plan = elapsed(this.#monotonicNow(), stageStart)
    if (!plan.isClaim) return this.#finish(false, [], [], trace, startedAt)

    const assetStart = this.#monotonicNow()
    const assetsPromise = this.#validateAssets(plan.assets, claim, deadlineAt, trace).then((assets) => {
      trace.timingsMs.assets = elapsed(this.#monotonicNow(), assetStart)
      return assets
    })
    const initialQueries = normalizeQueries(plan.queries, 6, 1)
    const searchStart = this.#monotonicNow()
    let found = await this.#searchRound(initialQueries, deadlineAt, trace)
    trace.timingsMs.search = elapsed(this.#monotonicNow(), searchStart)

    if (
      this.options.aiClient
      && this.#remaining(deadlineAt) >= Math.max(
        MIN_REFINE_REMAINING_MS,
        found.length > 0 ? REFINE_WITH_RESULTS_MIN_MS : REFINE_WITHOUT_RESULTS_MIN_MS,
      )
      && shouldRefine(claim, found)
    ) {
      const refineStart = this.#monotonicNow()
      const refinedQueries = await this.#refine(claim, plan, initialQueries, found, deadlineAt, trace)
      trace.timingsMs.refine = elapsed(this.#monotonicNow(), refineStart)
      if (refinedQueries.length > 0) {
        const refined = await this.#searchRound(refinedQueries, deadlineAt, trace)
        found = dedupeCandidates([...found, ...refined])
        trace.timingsMs.search += trace.rounds.at(-1)?.durationMs ?? 0
      }
    }

    if (this.options.rank !== true) {
      const assets = await assetsPromise
      return this.#finish(
        true,
        found.slice(0, this.options.maxCandidates ?? MAX_RANK_CANDIDATES).map(stripEventTitle),
        assets,
        trace,
        startedAt,
      )
    }
    const rankable = found.slice(0, MAX_RANK_CANDIDATES)
    const rankStart = this.#monotonicNow()
    const ranked = await this.#rank(claim, rankable, deadlineAt, trace)
    trace.timingsMs.rank = elapsed(this.#monotonicNow(), rankStart)
    const assets = await assetsPromise
    return this.#finish(true, ranked.map(stripEventTitle), assets, trace, startedAt)
  }

  async #plan(claim: string, deadlineAt: number, trace: FinderTrace): Promise<FinderPlan> {
    if (this.options.aiClient && this.#remaining(deadlineAt) > 0) {
      try {
        const result = await this.#bounded(
          this.options.aiClient.completeJson({
            system: PLAN_PROMPT,
            // Markets are dated ("…in December?", "…by March 2027?"); without today's date the model
            // cannot tell which meeting "lower the target range" refers to (live: it missed the
            // December decision market and searched only yields and the dollar).
            user: `Today (UTC): ${new Date(this.#now()).toISOString().slice(0, 10)}\nClaim: ${claim}`,
            schema: FinderPlanSchema,
            maxTokens: 700,
            // Planning is the step that makes matching smart; the gateway sometimes needs 5-7 s for it.
            // Give it the overall budget minus room for one search round, not the per-call cap.
            timeoutMs: Math.max(1, Math.floor(this.#remaining(deadlineAt) - PLAN_SEARCH_RESERVE_MS)),
          }),
          deadlineAt,
        )
        if (result) return { ...result, queries: normalizeQueries(result.queries, 6, 2) }
      } catch (error) {
        this.#report('Market finder plan failed; using keywords', error)
      }
    }
    addFallback(trace, 'plan')
    const query = await this.#heuristic.derive(claim)
    if (!query) return { isClaim: false, subject: [], event: '', affectedOutcomes: [], queries: [], assets: [] }
    return {
      isClaim: true,
      subject: [],
      event: '',
      affectedOutcomes: [],
      queries: keywordFallbackQueries(query),
      assets: [],
    }
  }

  async #refine(
    claim: string,
    plan: FinderPlan,
    previousQueries: readonly string[],
    candidates: readonly MarketSearchCandidate[],
    deadlineAt: number,
    trace: FinderTrace,
  ): Promise<string[]> {
    const client = this.options.aiClient
    if (!client) return []
    try {
      const result = await this.#bounded(client.completeJson({
        system: REFINE_PROMPT,
        user: JSON.stringify({
          claim,
          plan,
          previousQueries,
          titlesFound: candidates.slice(0, 25).map(({ eventTitle, question }) => ({ eventTitle, question })),
        }),
        schema: RefineSchema,
        maxTokens: 300,
        timeoutMs: this.#aiBudget(deadlineAt),
      }), deadlineAt)
      if (!result) {
        addFallback(trace, 'refine')
        return []
      }
      const previous = new Set(previousQueries.map(queryKey))
      return normalizeQueries(result.queries, 4, 2).filter((query) => !previous.has(queryKey(query)))
    } catch (error) {
      addFallback(trace, 'refine')
      this.#report('Market finder refinement failed; keeping first-round results', error)
      return []
    }
  }

  async #rank(
    claim: string,
    candidates: readonly MarketSearchCandidate[],
    deadlineAt: number,
    trace: FinderTrace,
  ): Promise<MarketSearchCandidate[]> {
    if (candidates.length === 0 || !this.options.aiClient || this.#remaining(deadlineAt) <= 0) {
      addFallback(trace, 'rank')
      if (this.#remaining(deadlineAt) <= 0) addFallback(trace, 'deadline')
      return [...candidates]
    }
    try {
      const result = await this.#bounded(this.options.aiClient.completeJson({
        system: RANK_PROMPT,
        user: JSON.stringify({
          claim,
          candidates: candidates.map(({ marketId, eventTitle, question, rules }) => ({
            marketId,
            eventTitle,
            question,
            rules: rules.slice(0, 160),
          })),
        }),
        schema: RankSchema,
        maxTokens: 700,
        // Rank is the last AI step: give it whatever the overall deadline leaves, not the per-call cap.
        timeoutMs: Math.max(1, Math.floor(this.#remaining(deadlineAt))),
      }), deadlineAt)
      if (!result) throw new Error('AI rank returned no result')
      const byId = new Map(candidates.map((candidate) => [candidate.marketId, candidate]))
      const seen = new Set<string>()
      return result.ranked
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => byId.has(item.marketId) && !seen.has(item.marketId) && seen.add(item.marketId))
        .sort((left, right) => relationOrder(left.item.relation) - relationOrder(right.item.relation) || left.index - right.index)
        .map(({ item }) => byId.get(item.marketId)!)
    } catch (error) {
      addFallback(trace, 'rank')
      if (
        this.#remaining(deadlineAt) <= 0
        || toError(error).message.includes('deadline exceeded')
      ) addFallback(trace, 'deadline')
      this.#report('Market finder rank failed; keeping search order', error)
      return [...candidates]
    }
  }

  async #searchRound(
    queries: readonly string[],
    deadlineAt: number,
    trace: FinderTrace,
  ): Promise<MarketSearchCandidate[]> {
    const startedAt = this.#monotonicNow()
    const lists = await Promise.all(queries.map((query) => this.#search(query, deadlineAt, trace)))
    // Round-robin across queries so every phrasing's best hits survive the cap, not just query 1's.
    const candidates = dedupeCandidates(interleave(lists))
    trace.rounds.push({
      queries: [...queries],
      resultCount: candidates.length,
      durationMs: elapsed(this.#monotonicNow(), startedAt),
    })
    return candidates
  }

  async #search(
    query: string,
    deadlineAt: number,
    trace: FinderTrace,
  ): Promise<MarketSearchCandidate[]> {
    const key = queryKey(query)
    const now = this.#now()
    const cached = this.#cache.get(key)
    if (cached && cached.expiresAt > now) return cached.candidates
    const budgetMs = Math.min(SEARCH_TIMEOUT_MS, this.#remaining(deadlineAt))
    if (budgetMs <= 0) {
      addFallback(trace, 'deadline')
      return []
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), budgetMs)
    try {
      const values = await this.#bounded(this.options.search(query, 8, controller.signal), deadlineAt, budgetMs)
      const candidates = values.map((candidate) => normalizeSearchCandidate(candidate))
      this.#cache.set(key, { expiresAt: now + SEARCH_CACHE_MS, candidates })
      return candidates
    } catch (error) {
      addFallback(trace, 'search')
      if (
        this.#remaining(deadlineAt) <= 0
        || controller.signal.aborted
        || toError(error).message.includes('deadline exceeded')
      ) addFallback(trace, 'deadline')
      this.#report('Market finder search failed', error)
      return []
    } finally {
      clearTimeout(timer)
    }
  }

  async #validateAssets(
    proposed: readonly RoutedAsset[],
    claim: string,
    deadlineAt: number,
    trace: FinderTrace,
  ): Promise<RoutedAsset[]> {
    if (this.#remaining(deadlineAt) <= 0) return []
    try {
      const symbols = await this.#bounded(this.options.universe.symbols(), deadlineAt)
      const suggestions = proposed.length > 0 ? proposed : heuristicRoutedAssets(claim, symbols)
      return suggestions
        .map(({ symbol, direction }) => ({ symbol: symbol.trim().toUpperCase(), direction }))
        .filter(({ symbol }) => symbols.has(symbol))
        .filter((asset, index, all) => all.findIndex(({ symbol }) => symbol === asset.symbol) === index)
        .slice(0, 2)
    } catch (error) {
      addFallback(trace, 'assets')
      this.#report('Market finder asset validation failed', error)
      return []
    }
  }

  async #bounded<T>(promise: Promise<T>, deadlineAt: number, capMs = Number.POSITIVE_INFINITY): Promise<T> {
    const timeoutMs = Math.min(this.#remaining(deadlineAt), capMs)
    if (timeoutMs <= 0) throw new Error('Market finder deadline exceeded')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Market finder deadline exceeded')), timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  #aiBudget(deadlineAt: number): number {
    return Math.max(1, Math.floor(Math.min(this.options.aiTimeoutMs ?? Number.POSITIVE_INFINITY, this.#remaining(deadlineAt))))
  }

  #remaining(deadlineAt: number): number {
    return Math.max(0, deadlineAt - this.#monotonicNow())
  }

  #finish(
    isClaim: boolean,
    candidates: CandidateMarket[],
    assets: RoutedAsset[],
    trace: FinderTrace,
    startedAt: number,
  ): FinderResult {
    trace.timingsMs.total = elapsed(this.#monotonicNow(), startedAt)
    if (this.#traceEnabled) {
      console.info('[market-finder]', JSON.stringify({
        rounds: trace.rounds.map(({ queries, resultCount, durationMs }) => ({
          queryCount: queries.length,
          resultCount,
          durationMs,
        })),
        timingsMs: trace.timingsMs,
        fallbacks: trace.fallbacks,
        candidateCount: candidates.length,
        assetCount: assets.length,
      }))
    }
    return { isClaim, candidates, assets, trace }
  }

  #report(message: string, error: unknown): void {
    const cause = error instanceof Error ? error : new Error(String(error))
    this.#reportError(new Error(`${message}: ${cause.message}`, { cause }))
  }
}

function emptyTrace(): FinderTrace {
  return {
    rounds: [],
    timingsMs: { plan: 0, search: 0, refine: 0, rank: 0, assets: 0, total: 0 },
    fallbacks: [],
  }
}

function normalizeQueries(queries: readonly string[], limit: number, minWords: number): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of queries) {
    const query = truncateQuery(raw)
    if (query.split(' ').length < minWords) continue
    const key = queryKey(query)
    if (!query || seen.has(key)) continue
    seen.add(key)
    normalized.push(query)
    if (normalized.length >= limit) break
  }
  return normalized
}

function truncateQuery(value: string): string {
  return value.trim().replace(/\s+/g, ' ').split(' ').slice(0, 6).join(' ').slice(0, 80)
}

function queryKey(query: string): string {
  return query.toLocaleLowerCase('en-US')
}

function normalizeSearchCandidate(candidate: CandidateMarket | MarketSearchCandidate): MarketSearchCandidate {
  return { ...candidate, eventTitle: 'eventTitle' in candidate ? candidate.eventTitle : '' }
}

function stripEventTitle({ eventTitle: _eventTitle, ...candidate }: MarketSearchCandidate): CandidateMarket {
  return candidate
}

function dedupeCandidates(candidates: readonly MarketSearchCandidate[]): MarketSearchCandidate[] {
  return [...new Map(candidates.map((candidate) => [candidate.marketId, candidate])).values()]
}

function shouldRefine(claim: string, candidates: readonly MarketSearchCandidate[]): boolean {
  if (candidates.length < 3) return true
  const claimTerms = significantTerms(claim)
  return !candidates.some(({ eventTitle, question }) =>
    [...significantTerms(`${eventTitle} ${question}`)].some((term) => claimTerms.has(term)),
  )
}

const TOPIC_STOP_WORDS = new Set([
  'about', 'after', 'before', 'from', 'have', 'just', 'market', 'says', 'that', 'the', 'their',
  'this', 'will', 'with', 'would',
])

function significantTerms(value: string): Set<string> {
  const terms = (value.toLocaleLowerCase('en-US').match(/[a-z0-9]+/g) ?? [])
    .filter((term) => term.length >= 3 && !TOPIC_STOP_WORDS.has(term))
  return new Set(terms)
}

function relationOrder(relation: 'direct' | 'related'): number {
  return relation === 'direct' ? 0 : 1
}

function addFallback(trace: FinderTrace, stage: FallbackStage): void {
  if (!trace.fallbacks.includes(stage)) trace.fallbacks.push(stage)
}

function elapsed(now: number, startedAt: number): number {
  return Math.max(0, Math.round(now - startedAt))
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function interleave<T>(lists: readonly (readonly T[])[]): T[] {
  const out: T[] = []
  const longest = Math.max(0, ...lists.map((list) => list.length))
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) if (index < list.length) out.push(list[index]!)
  }
  return out
}

/**
 * Without a plan, one long keyword string rarely matches a market title (live: "Powell the Fed cut
 * rates December" -> 0 results, while "Fed December" finds the December decision event). Search
 * several short slices instead: leading pairs, plus the first and last keyword together.
 */
export function keywordFallbackQueries(keywords: string): string[] {
  const words = keywords.split(/\s+/).filter((word) => word.length >= 3)
  if (words.length <= 2) return words.length ? [words.join(' ')] : []
  const queries = [
    words.slice(0, 3).join(' '),
    `${words[0]} ${words.at(-1)}`,
    words.slice(-2).join(' '),
    words.slice(1, 3).join(' '),
  ]
  return [...new Set(queries.map((query) => query.trim()).filter(Boolean))].slice(0, 4)
}
