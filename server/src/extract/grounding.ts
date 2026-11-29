import type { CandidateMarket } from '@pricedin/shared'
import type { Extraction, Extractor } from './types.js'

export const MIN_MATERIALITY = 0.6

export function normalizeQuote(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function groundingKey(quote: string, marketId: string): string {
  return `${normalizeQuote(quote)}\u0000${marketId}`
}

export function groundExtractions(
  windowText: string,
  candidates: readonly CandidateMarket[],
  extractions: readonly Extraction[],
  seenExtractions: Set<string>,
): Extraction[] {
  const normalizedWindow = normalizeQuote(windowText)
  const candidateIds = new Set(candidates.map((candidate) => candidate.marketId))
  const accepted: Extraction[] = []
  const quoteCounts = new Map<string, number>()
  for (const key of seenExtractions) {
    const normalizedQuote = key.split('\u0000', 1)[0]!
    quoteCounts.set(normalizedQuote, (quoteCounts.get(normalizedQuote) ?? 0) + 1)
  }

  for (const extraction of extractions) {
    const normalizedQuote = normalizeQuote(extraction.quote)
    if (
      normalizedQuote.length === 0 ||
      !normalizedWindow.includes(normalizedQuote) ||
      !candidateIds.has(extraction.marketId) ||
      !Number.isFinite(extraction.materiality) ||
      extraction.materiality < MIN_MATERIALITY ||
      seenExtractions.has(groundingKey(extraction.quote, extraction.marketId)) ||
      overlapsSeenQuote(normalizedQuote, extraction.marketId, seenExtractions) ||
      (quoteCounts.get(normalizedQuote) ?? 0) >= 2
    ) {
      continue
    }
    seenExtractions.add(groundingKey(extraction.quote, extraction.marketId))
    quoteCounts.set(normalizedQuote, (quoteCounts.get(normalizedQuote) ?? 0) + 1)
    accepted.push(extraction)
  }

  return accepted
}

/**
 * The extractor re-reads a sliding 30 s window, so the same statement can come back quoted
 * slightly longer or shorter. Treat a quote that contains, or is contained in, an already
 * accepted quote for the same market as the same call.
 */
function overlapsSeenQuote(normalizedQuote: string, marketId: string, seen: ReadonlySet<string>): boolean {
  for (const key of seen) {
    const separator = key.indexOf('\u0000')
    if (key.slice(separator + 1) !== marketId) continue
    const seenQuote = key.slice(0, separator)
    if (seenQuote.includes(normalizedQuote) || normalizedQuote.includes(seenQuote)) return true
  }
  return false
}

export class GroundingExtractor implements Extractor {
  constructor(private readonly delegate: Extractor) {}

  async extract(windowText: string, candidates: CandidateMarket[]): Promise<Extraction[]> {
    const proposed = await this.delegate.extract(windowText, candidates)
    return groundExtractions(windowText, candidates, proposed, new Set())
  }
}
