import {
  NOISE_FLOOR_PTS,
  classify,
  midAt,
  type Direction,
  type TapePoint,
  type VerdictSnapshot,
} from '@pricedin/shared'

export const DEFAULT_PRE_POST_MS = 60 * 60_000
export const FORWARDED_WINDOW_CAP_MS = 24 * 60 * 60_000
export const GROUP_NOISE_LOOKBACK_MS = 6 * 60 * 60_000
export const GROUP_NOISE_STEP_MS = 60_000

export type FollowUpHorizon = '60s' | '5m' | '1h'

export interface SincePostMove {
  horizon: FollowUpHorizon
  /** Move in the claim's expected direction. */
  movePts: number
  z: number
}

export interface GroupWindow {
  start: number
  end: number
}

const FOLLOW_UP_MS: Record<FollowUpHorizon, number> = {
  '60s': 60_000,
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
}

export function beforePostWindow(
  postedAt: number,
  originalPostedAt: number | undefined,
  prePostMs = DEFAULT_PRE_POST_MS,
): GroupWindow {
  if (!Number.isFinite(prePostMs) || prePostMs <= 0) {
    throw new RangeError('prePostMs must be a positive finite duration')
  }
  const start =
    originalPostedAt === undefined
      ? postedAt - prePostMs
      : Math.max(Math.min(originalPostedAt, postedAt), postedAt - FORWARDED_WINDOW_CAP_MS)
  return { start, end: postedAt }
}

/** Random-walk-scaled noise from one-minute changes in the six hours before a window. */
export function horizonScaledNoise(
  points: readonly TapePoint[],
  windowStart: number,
  horizonMs: number,
): number {
  if (!Number.isFinite(horizonMs) || horizonMs < 0) {
    throw new RangeError('horizonMs must be a non-negative finite duration')
  }
  const changes: number[] = []
  let previous = midAt(points, windowStart - GROUP_NOISE_LOOKBACK_MS)?.mid
  for (
    let t = windowStart - GROUP_NOISE_LOOKBACK_MS + GROUP_NOISE_STEP_MS;
    t <= windowStart;
    t += GROUP_NOISE_STEP_MS
  ) {
    const current = midAt(points, t)?.mid
    if (current !== undefined && previous !== undefined) changes.push(current - previous)
    if (current !== undefined) previous = current
  }
  if (changes.length < 2) return NOISE_FLOOR_PTS
  const mean = changes.reduce((sum, change) => sum + change, 0) / changes.length
  const variance =
    changes.reduce((sum, change) => sum + (change - mean) ** 2, 0) /
    (changes.length - 1)
  const scaled = Math.sqrt(variance) * Math.sqrt(horizonMs / GROUP_NOISE_STEP_MS)
  return Math.max(NOISE_FLOOR_PTS, scaled)
}

export function beforePostSnapshot(
  points: readonly TapePoint[],
  window: GroupWindow,
  expectedDirection: Direction,
): VerdictSnapshot | undefined {
  const atStart = midAt(points, window.start)
  const atEnd = midAt(points, window.end)
  if (!atStart || !atEnd) return undefined
  const movePts = atEnd.mid - atStart.mid
  const noisePts = horizonScaledNoise(points, window.start, window.end - window.start)
  const signedMove = expectedDirection === 'up' ? movePts : -movePts
  const z = signedMove / noisePts
  return {
    verdict: classify(z, atEnd.spread),
    priceAtQuote: round1(atStart.mid),
    priceNow: round1(atEnd.mid),
    movePts: round1(movePts),
    noisePts: round1(noisePts),
    z: round2(z),
    spreadPts: round1(atEnd.spread),
    final: true,
  }
}

export function sincePostMove(
  points: readonly TapePoint[],
  postedAt: number,
  expectedDirection: Direction,
  horizon: FollowUpHorizon,
): SincePostMove | undefined {
  const atPost = midAt(points, postedAt)
  const atHorizon = midAt(points, postedAt + FOLLOW_UP_MS[horizon])
  if (!atPost || !atHorizon) return undefined
  const rawMove = atHorizon.mid - atPost.mid
  const movePts = expectedDirection === 'up' ? rawMove : -rawMove
  const noisePts = horizonScaledNoise(points, postedAt, FOLLOW_UP_MS[horizon])
  return { horizon, movePts: round1(movePts), z: round2(movePts / noisePts) }
}

export function followUpMs(horizon: FollowUpHorizon): number {
  return FOLLOW_UP_MS[horizon]
}

const round1 = (value: number): number => Math.round(value * 10) / 10
const round2 = (value: number): number => Math.round(value * 100) / 100
