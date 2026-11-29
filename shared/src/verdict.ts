// "Is it priced in?" — pure verdict math. Compare the signed price move with recent market noise.
import type { Direction, Verdict, VerdictSnapshot } from './protocol.js'

export const NOISE_FLOOR_PTS = 0.5
export const ILLIQUID_SPREAD_PTS = 3
export const Z_AGAINST = -1.5
export const Z_PARTLY = 1.0
export const Z_PRICED_IN = 2.5
export const NOISE_LOOKBACK_MS = 10 * 60_000
export const NOISE_STEP_MS = 10_000

export interface TapePoint {
  t: number // epoch ms
  mid: number // points 0–100
  spread: number // points
}

/** Last known mid at or before `t` (step function). Undefined if the tape starts after `t`. */
export function midAt(points: readonly TapePoint[], t: number): TapePoint | undefined {
  let lo = 0
  let hi = points.length - 1
  let found: TapePoint | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const p = points[mid]!
    if (p.t <= t) {
      found = p
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/** Std-dev of `stepMs` mid changes over [end - lookbackMs, end], floored at NOISE_FLOOR_PTS. */
export function noisePts(
  points: readonly TapePoint[],
  end: number,
  lookbackMs = NOISE_LOOKBACK_MS,
  stepMs = NOISE_STEP_MS,
): number {
  const changes: number[] = []
  let prev = midAt(points, end - lookbackMs)?.mid
  for (let t = end - lookbackMs + stepMs; t <= end; t += stepMs) {
    const cur = midAt(points, t)?.mid
    if (cur !== undefined && prev !== undefined) changes.push(cur - prev)
    if (cur !== undefined) prev = cur
  }
  if (changes.length < 2) return NOISE_FLOOR_PTS
  const mean = changes.reduce((a, b) => a + b, 0) / changes.length
  const variance = changes.reduce((a, b) => a + (b - mean) ** 2, 0) / (changes.length - 1)
  return Math.max(NOISE_FLOOR_PTS, Math.sqrt(variance))
}

export function classify(z: number, spreadPts: number): Verdict {
  if (spreadPts > ILLIQUID_SPREAD_PTS) return 'ILLIQUID'
  if (z <= Z_AGAINST) return 'AGAINST'
  if (z < Z_PARTLY) return 'UNPRICED'
  if (z < Z_PRICED_IN) return 'PARTLY'
  return 'PRICED_IN'
}

export interface VerdictInput {
  points: readonly TapePoint[]
  saidAt: number
  now: number
  expectedDirection: Direction
  broadcastDelayMs?: number
  windowEndsAt: number
}

/** Returns undefined when the tape has no price at the (delay-corrected) quote time or now. */
export function computeVerdict(input: VerdictInput): VerdictSnapshot | undefined {
  const quoteT = input.saidAt - (input.broadcastDelayMs ?? 0)
  const evalT = Math.min(input.now, input.windowEndsAt)
  const atQuote = midAt(input.points, quoteT)
  const atNow = midAt(input.points, evalT)
  if (!atQuote || !atNow) return undefined
  const movePts = atNow.mid - atQuote.mid
  const noise = noisePts(input.points, quoteT)
  const signed = input.expectedDirection === 'up' ? movePts : -movePts
  const z = signed / noise
  return {
    verdict: classify(z, atNow.spread),
    priceAtQuote: round1(atQuote.mid),
    priceNow: round1(atNow.mid),
    movePts: round1(movePts),
    noisePts: round1(noise),
    z: Math.round(z * 100) / 100,
    spreadPts: round1(atNow.spread),
    final: input.now >= input.windowEndsAt,
  }
}

const round1 = (n: number) => Math.round(n * 10) / 10
