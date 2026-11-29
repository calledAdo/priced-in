import type {
  ClaimSource,
  Direction,
  ImpactLine,
  MarketResolution,
  VerdictSnapshot,
} from '@pricedin/shared'

export interface EvidenceSource {
  url: string
  params: Record<string, unknown>
}

export interface EvidencePoint {
  t: number
  mid: number
  spread?: number
}

export interface RelatedEvidencePoint {
  t: number
  price: number
}

export interface CallEvidence {
  callId: string
  computedAt: number
  verdictInputs: {
    saidAt: number
    windowStart: number
    windowEnd: number
    expectedDirection: Direction
    broadcastDelayMs?: number
  }
  primary: {
    venue: 'polymarket'
    tokenId: string
    source: EvidenceSource
    points: EvidencePoint[]
  }
  related?: Array<{
    venue: string
    symbol: string
    source: EvidenceSource
    points: RelatedEvidencePoint[]
  }>
  impacts?: Array<{
    line: ImpactLine
    source: EvidenceSource
    points: EvidencePoint[]
  }>
  claimSource?: ClaimSource
  resolution?: MarketResolution
  /** The snapshot stored with the call. verifyEvidence compares this with a fresh calculation. */
  recomputed?: VerdictSnapshot
}

