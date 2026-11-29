// Cross-venue fusion: compare the primary (Polymarket) verdict with a related instrument's.
// Supervisor-owned, pure. "Moved" means |z| >= Z_PARTLY in the expected or opposite direction.
import type { CrossVenueRelation, VerdictSnapshot } from './protocol.js'
import { classify, NOISE_FLOOR_PTS, Z_PARTLY, type TapePoint } from './verdict.js'

/** Noise floor for log-price tapes, in basis points (perps are far less noisy per bp than odds per pt). */
export const NOISE_FLOOR_BPS = 2

function moved(snapshot: VerdictSnapshot): -1 | 0 | 1 {
  if (snapshot.z >= Z_PARTLY) return 1
  if (snapshot.z <= -Z_PARTLY) return -1
  return 0
}

/**
 * Both snapshots carry z signed by their own expected direction, so +1 means "moved the way the claim implies".
 * CONFIRMS: both moved the implied way. LAGS: primary moved, related has not (yet).
 * LEADS: related moved, primary has not. DIVERGES: they moved in opposite implied directions,
 * or either moved against the claim while the other confirmed. QUIET: neither moved.
 */
export function crossVenueRelation(primary: VerdictSnapshot, related: VerdictSnapshot): CrossVenueRelation {
  const a = moved(primary)
  const b = moved(related)
  if (a === 0 && b === 0) return 'QUIET'
  if (a !== 0 && b === 0) return 'LAGS'
  if (a === 0 && b !== 0) return 'LEADS'
  return a === b ? 'CONFIRMS' : 'DIVERGES'
}

/**
 * Convert raw venue prices to a log-price tape in basis points relative to `ref`,
 * so computeVerdict() runs unchanged (spread is passed in bps; use 0 when unknown).
 * The verdict's noise floor is NOISE_FLOOR_PTS (0.5); callers wanting NOISE_FLOOR_BPS
 * should rescale with withNoiseFloor().
 */
export function toBpsTape(points: readonly { t: number; price: number; spreadBps?: number }[], ref: number): TapePoint[] {
  if (!(ref > 0)) throw new Error('toBpsTape: ref price must be > 0')
  return points
    .filter((p) => p.price > 0)
    .map((p) => ({ t: p.t, mid: 10_000 * Math.log(p.price / ref), spread: p.spreadBps ?? 0 }))
}

/** Re-derive z/verdict for a bps snapshot using the bps noise floor. */
export function withNoiseFloor(snapshot: VerdictSnapshot, floor = NOISE_FLOOR_BPS): VerdictSnapshot {
  if (snapshot.noisePts >= floor || NOISE_FLOOR_PTS >= floor) return snapshot
  const signedMove = snapshot.z * snapshot.noisePts
  const z = Math.round((signedMove / floor) * 100) / 100
  return { ...snapshot, noisePts: floor, z, verdict: classify(z, snapshot.spreadPts) }
}
