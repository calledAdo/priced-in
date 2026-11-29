import type { CandidateMarket } from '@pricedin/shared'
import { z } from 'zod'
import type { AiClient } from '../ai/index.js'
import type { InstrumentUniverse } from '../instruments/types.js'
import { RulesExtractor } from './rules.js'
import type { Extraction, Extractor } from './types.js'

// 4 lines (primary + 3) cover the lens (primary + 2); every extra scored line costs ~1-2 s of output.
const MAX_EVENTS = 4
const MIN_IMPACT = 0.3

export const ExtractionSchema = z.object({
  events: z.array(
    z.object({
      quote: z.string(),
      event: z.string(),
      marketId: z.string(),
      expectedDirection: z.enum(['up', 'down']),
      materiality: z.number(),
      impact: z.number(),
      relation: z.enum(['direct', 'second_order']),
      reason: z.string(),
    }),
  ).max(MAX_EVENTS),
  assets: z.array(z.object({
    symbol: z.string().max(20),
    impact: z.number(),
  })).max(2).default([]),
})
type ModelAsset = z.infer<typeof ExtractionSchema>['assets'][number]

export interface LlmExtractorOptions {
  fallback?: Extractor
  timeoutMs?: number
  report?: (message: string, error?: unknown) => void
  universe?: InstrumentUniverse
}

export class LlmExtractor implements Extractor {
  readonly #fallback: Extractor
  readonly #timeoutMs: number
  readonly #report: (message: string, error?: unknown) => void
  readonly #universe: InstrumentUniverse | undefined

  constructor(
    private readonly client: AiClient,
    options: LlmExtractorOptions = {},
  ) {
    this.#fallback = options.fallback ?? new RulesExtractor()
    this.#timeoutMs = options.timeoutMs ?? 2_500
    this.#report = options.report ?? ((message, error) => console.error(message, error ?? ''))
    this.#universe = options.universe
  }

  async extract(windowText: string, candidates: CandidateMarket[]): Promise<Extraction[]> {
    // No "busy" short-circuit: it silently returned [] for a concurrent call (e.g. two Telegram chats).
    // Callers that must not overlap (the glasses session) already single-flight extraction.
    try {
      const response = await this.client.completeJson({
        system: buildSystemPrompt(candidates),
        // Today's date lets the model map undated speech to the right dated market (next meeting).
        user: `Today (UTC): ${new Date().toISOString().slice(0, 10)}
Transcript window:
${windowText}`,
        schema: ExtractionSchema,
        maxTokens: 2_000,
        timeoutMs: this.#timeoutMs,
      })
      if (!response) {
        // The model's answer failed schema validation twice; say so and use the rules instead of
        // reporting "no events" as if the model had decided there were none.
        this.#report('LLM extraction returned no valid JSON; using rules')
        return this.#fallback.extract(windowText, candidates)
      }
      const assets = await this.#normalizeAssets(response.assets)
      const candidateIds = new Set(candidates.map(({ marketId }) => marketId))
      return response.events.flatMap((event): Extraction[] => {
        if (!candidateIds.has(event.marketId)) return []
        const impact = normalizeImpact(event.impact, event.expectedDirection, event.relation)
        if (impact === undefined) return []
        return [{
          ...event,
          event: event.event.slice(0, 80),
          materiality: Math.min(1, Math.max(0, event.materiality)),
          impact,
          reason: event.reason.slice(0, 100),
          ...(assets.length > 0 ? { assets } : {}),
        }]
      })
    } catch (error) {
      this.#report('LLM extraction failed; using rules', error)
      return this.#fallback.extract(windowText, candidates)
    }
  }

  async #normalizeAssets(
    proposed: readonly ModelAsset[],
  ): Promise<NonNullable<Extraction['assets']>> {
    if (proposed.length === 0 || !this.#universe) return []
    try {
      const universe = await this.#universe.symbols()
      const seen = new Set<string>()
      return proposed.flatMap(({ symbol: rawSymbol, impact }): NonNullable<Extraction['assets']> => {
        const symbol = rawSymbol.trim().toUpperCase()
        const magnitude = Math.min(1, Math.abs(impact))
        if (!universe.has(symbol) || seen.has(symbol) || magnitude < MIN_IMPACT) return []
        seen.add(symbol)
        return [{ symbol, impact: impact < 0 ? -magnitude : magnitude }]
      }).slice(0, 2)
    } catch (error) {
      this.#report('Hyperliquid universe validation failed; dropping extracted assets', error)
      return []
    }
  }
}

export function normalizeImpact(
  rawImpact: number,
  expectedDirection: 'up' | 'down',
  relation: 'direct' | 'second_order',
): number | undefined {
  if (!Number.isFinite(rawImpact)) return undefined
  const magnitude = relation === 'direct' ? 1 : Math.min(1, Math.abs(rawImpact))
  if (magnitude < MIN_IMPACT) return undefined
  return expectedDirection === 'up' ? magnitude : -magnitude
}

export function buildSystemPrompt(candidates: readonly CandidateMarket[]): string {
  return `You are a market-moving-statement detector.

Return events only when the transcript contains new information that changes the probability of a candidate market resolving YES under its rules.
- ONLY use marketIds from the candidate list below.
- quote must be copied character-for-character from the transcript.
- Return no events for small talk, restated old news, negated possibilities, or anything that does not change YES probability.
- expectedDirection is the direction of the market's YES probability if the claim is true.
- A claim can also LOWER a market's YES: a claim that contradicts a market's outcome counts (e.g. "the Fed will cut" lowers a "Fed hikes" market; expectedDirection "down").
- Return at most ${MAX_EVENTS} affected markets, at most one event per market. Include direct markets and strong second-order outcomes.
- When one statement affects several markets, repeat the same shortest sufficient verbatim quote for each event.
- impact is signed for the market's YES probability. direct means the claim decides/contradicts the market and MUST have magnitude 1. Strong knock-ons are 0.6-0.9; usual co-movement is 0.3-0.6; omit below 0.3. The sign MUST agree with expectedDirection (up positive, down negative).
- relation is "direct" only when the claim decides or contradicts the market; otherwise "second_order".
- reason is <= 60 chars and explains the causal link.
- Knock-on effects are expected, not optional: e.g. a Fed cut (or dovish surprise) lowers Treasury yields and the dollar (DXY) and lifts equity indexes and BTC; a hike does the opposite. Score such candidates 0.3-0.8 when listed.
- Threshold markets: "X above Y?" YES falls when X is expected to fall (negative impact); "X below Y?" YES rises.
- Use today's date to map undated statements to the right dated market (e.g. the next scheduled meeting).
- Also return up to two Hyperliquid perp assets as {symbol, impact}, where impact is signed for expected asset price direction. Omit weak effects below 0.3.
- Every event has exactly these fields: marketId, quote, event, expectedDirection, materiality, impact, relation, reason.
- Return {"events": [], "assets": []} when nothing qualifies.

Candidate markets:
${JSON.stringify(candidates.map(({ marketId, question, rules }) => ({ marketId, question, rules: rules.slice(0, 160) })))}`
}
