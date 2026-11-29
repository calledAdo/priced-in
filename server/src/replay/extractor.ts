import { normalizeQuote } from '../extract/grounding.js'
import type { Extraction, Extractor } from '../extract/types.js'
import type { CandidateMarket } from '@pricedin/shared'
import type { ReplayMarket } from './load.js'

const NEGATION = /\b(?:not|never|no longer|isn't|aren't|wasn't|weren't|won't|wouldn't|cannot|can't)\b/i

export class ReplayRulesExtractor implements Extractor {
  readonly #markets: ReadonlyMap<string, ReplayMarket>

  constructor(markets: readonly ReplayMarket[]) {
    this.#markets = new Map(markets.map((market) => [market.marketId, market]))
  }

  async extract(windowText: string, candidates: CandidateMarket[]): Promise<Extraction[]> {
    const sentences = windowText
      .split(/(?<=[.!?])\s+|\n+/)
      .map((sentence) => sentence.trim())
      .filter(Boolean)
    const extractions: Extraction[] = []

    for (const baseCandidate of candidates) {
      const candidate = this.#markets.get(baseCandidate.marketId)
      if (!candidate) continue
      const match = candidate.directionHints.flatMap((hint) => {
        const keyword = normalizeQuote(hint.keyword)
        const sentence = sentences.find((value) =>
          !NEGATION.test(value) && normalizeQuote(value).includes(keyword),
        )
        return sentence ? [{ sentence, direction: hint.direction }] : []
      })[0]
      if (!match) continue
      extractions.push({
        quote: match.sentence,
        event: match.sentence.replace(/[.!?]+$/, '').slice(0, 80),
        marketId: candidate.marketId,
        expectedDirection: match.direction,
        materiality: 0.8,
      })
    }
    return extractions
  }
}
