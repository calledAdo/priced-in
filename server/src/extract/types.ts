import type { CandidateMarket, Direction, ImpactRelation } from '@pricedin/shared'

export interface ExtractedAsset {
  symbol: string
  /** Signed expected price impact, -1..1. */
  impact: number
}

export interface Extraction {
  quote: string
  event: string
  marketId: string
  expectedDirection: Direction
  materiality: number
  /** Optional only for compatibility with older replay extractors. Live/rule extractors set it. */
  impact?: number
  relation?: ImpactRelation
  reason?: string
  /** The transcript model returns one asset list for the claim; it is carried on each event. */
  assets?: ExtractedAsset[]
}

export interface Extractor {
  extract(windowText: string, candidates: CandidateMarket[]): Promise<Extraction[]>
}
