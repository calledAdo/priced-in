import type { ClaimSource, MarketResolution, SourceTier } from './protocol.js'

const TIER_RANK: Record<SourceTier, number> = { UNCONFIRMED: 0, ATTRIBUTED: 1, OFFICIAL: 2 }

export const TIER_MARK: Record<SourceTier, string> = { OFFICIAL: '✓', ATTRIBUTED: '↪', UNCONFIRMED: '?' }

/**
 * Returns the better-sourced of the two. A source can only be raised, never lowered, and ties keep
 * the current one (first evidence wins). Callers must only pass `next` built from a fetched
 * primary source or platform metadata, never from text inside the claim.
 */
export function raiseClaimSource(current: ClaimSource | undefined, next: ClaimSource | undefined): ClaimSource | undefined {
  if (!next) return current
  if (!current) return next
  return TIER_RANK[next.tier] > TIER_RANK[current.tier] ? next : current
}

export function sourceTierRank(tier: SourceTier): number {
  return TIER_RANK[tier]
}

/** Lens/Telegram badge, e.g. "✓ federalreserve.gov 14:00" or "? unconfirmed". */
export function sourceBadge(source: ClaimSource | undefined): string {
  if (!source) return `${TIER_MARK.UNCONFIRMED} unconfirmed`
  return `${TIER_MARK[source.tier]} ${source.label}`
}

/** Short resolution flag for the lens: "⚠ disputed", "resolution proposed", or "". */
export function resolutionFlag(resolution: MarketResolution | undefined): string {
  if (!resolution) return ''
  if (resolution.status === 'disputed') return '⚠ disputed'
  if (resolution.status === 'proposed') return 'res. proposed'
  if (resolution.status === 'resolved') return 'resolved'
  return ''
}
