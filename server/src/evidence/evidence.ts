import {
  NOISE_LOOKBACK_MS,
  NOISE_STEP_MS,
  computeVerdict,
  type CallCard,
  type TapePoint,
  type VerdictSnapshot,
} from '@pricedin/shared'
import {
  GROUP_NOISE_LOOKBACK_MS,
  GROUP_NOISE_STEP_MS,
  beforePostSnapshot,
} from '../pricedin/metrics.js'
import type { CallEvidence, EvidencePoint, EvidenceSource, RelatedEvidencePoint } from './types.js'

export const CLOB_HISTORY_URL = 'https://clob.polymarket.com/prices-history'
export const POLYMARKET_MARKET_WS_URL = 'wss://ws-subscriptions-clob.polymarket.com/ws/market'
export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info'
export const MAX_EVIDENCE_POINTS = 600

export interface SessionEvidenceInput {
  call: CallCard
  computedAt: number
  points: readonly TapePoint[]
  source: EvidenceSource
  broadcastDelayMs?: number
  /** Maps replay-clock timestamps back to the public source timestamps. */
  timeOffsetMs?: number
  related?: CallEvidence['related']
  impactTapes?: Array<{
    line: NonNullable<CallCard['impacts']>[number]
    points: readonly TapePoint[]
    source: EvidenceSource
  }>
}

export function buildSessionEvidence(input: SessionEvidenceInput): CallEvidence {
  const offset = input.timeOffsetMs ?? 0
  const saidAt = input.call.saidAt + offset
  const windowEnd = input.call.windowEndsAt + offset
  const quoteAt = saidAt - (input.broadcastDelayMs ?? 0)
  const mapped = input.points.map((point) => ({ ...point, t: point.t + offset }))
  const points = compactPoints(
    mapped,
    quoteAt - NOISE_LOOKBACK_MS,
    windowEnd,
    MAX_EVIDENCE_POINTS,
    sampleTimes(quoteAt - NOISE_LOOKBACK_MS, quoteAt, NOISE_STEP_MS).concat(windowEnd),
  )
  return {
    callId: input.call.callId,
    computedAt: input.computedAt,
    verdictInputs: {
      saidAt,
      windowStart: saidAt,
      windowEnd,
      expectedDirection: input.call.expectedDirection,
      ...(input.broadcastDelayMs === undefined ? {} : { broadcastDelayMs: input.broadcastDelayMs }),
    },
    primary: {
      venue: 'polymarket',
      tokenId: input.call.market.yesTokenId,
      source: input.source,
      points,
    },
    ...(input.related && input.related.length > 0 ? { related: input.related } : {}),
    ...(input.impactTapes && input.impactTapes.length > 0
      ? {
          impacts: input.impactTapes.map(({ line, points: impactPoints, source }) => ({
            line,
            source,
            points: compactPoints(
              impactPoints.map((point) => ({ ...point, t: point.t + offset })),
              quoteAt - NOISE_LOOKBACK_MS,
              windowEnd,
              MAX_EVIDENCE_POINTS,
              sampleTimes(quoteAt - NOISE_LOOKBACK_MS, quoteAt, NOISE_STEP_MS).concat(windowEnd),
            ),
          })),
        }
      : {}),
    ...(input.call.claimSource ? { claimSource: input.call.claimSource } : {}),
    ...(input.call.market.resolution ? { resolution: input.call.market.resolution } : {}),
    recomputed: input.call.snapshot,
  }
}

export interface GroupEvidenceInput {
  call: CallCard
  computedAt: number
  windowStart: number
  points: readonly TapePoint[]
  source: EvidenceSource
  related?: CallEvidence['related']
}

export function buildGroupEvidence(input: GroupEvidenceInput): CallEvidence {
  const evidenceEnd = input.points.reduce(
    (latest, point) => Math.max(latest, point.t),
    input.call.saidAt,
  )
  return {
    callId: input.call.callId,
    computedAt: input.computedAt,
    verdictInputs: {
      saidAt: input.call.saidAt,
      windowStart: input.windowStart,
      windowEnd: input.call.saidAt,
      expectedDirection: input.call.expectedDirection,
    },
    primary: {
      venue: 'polymarket',
      tokenId: input.call.market.yesTokenId,
      source: input.source,
      points: compactPoints(
        input.points,
        input.windowStart - GROUP_NOISE_LOOKBACK_MS,
        evidenceEnd,
        MAX_EVIDENCE_POINTS,
        sampleTimes(
          input.windowStart - GROUP_NOISE_LOOKBACK_MS,
          input.windowStart,
          GROUP_NOISE_STEP_MS,
        ).concat(input.call.saidAt, evidenceEnd),
      ),
    },
    ...(input.related && input.related.length > 0 ? { related: input.related } : {}),
    ...(input.call.claimSource ? { claimSource: input.call.claimSource } : {}),
    ...(input.call.market.resolution ? { resolution: input.call.market.resolution } : {}),
    recomputed: input.call.snapshot,
  }
}

export interface EvidenceVerification {
  matches: boolean
  stored: VerdictSnapshot | undefined
  recomputed: VerdictSnapshot | undefined
}

export function verifyEvidence(evidence: CallEvidence): EvidenceVerification {
  const points: TapePoint[] = evidence.primary.points.map((point) => ({
    t: point.t,
    mid: point.mid,
    spread: point.spread ?? 0,
  }))
  const { verdictInputs } = evidence
  const recomputed = isGroupEvidence(evidence)
    ? beforePostSnapshot(
        points,
        { start: verdictInputs.windowStart, end: verdictInputs.windowEnd },
        verdictInputs.expectedDirection,
      )
    : computeVerdict({
        points,
        saidAt: verdictInputs.saidAt,
        now: verdictInputs.windowEnd,
        expectedDirection: verdictInputs.expectedDirection,
        broadcastDelayMs: verdictInputs.broadcastDelayMs,
        windowEndsAt: verdictInputs.windowEnd,
      })
  return {
    matches: snapshotsEqual(evidence.recomputed, recomputed),
    stored: evidence.recomputed,
    recomputed,
  }
}

export function isGroupEvidence(evidence: CallEvidence): boolean {
  return evidence.verdictInputs.windowEnd <= evidence.verdictInputs.saidAt
}

export function compactPoints(
  points: readonly EvidencePoint[],
  start: number,
  end: number,
  limit = MAX_EVIDENCE_POINTS,
  anchors: readonly number[] = [],
): EvidencePoint[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError('Evidence point limit must be at least 2')
  const inWindow = points
    .filter((point) => point.t >= start && point.t <= end)
    .sort((left, right) => left.t - right.t)
  if (inWindow.length <= limit) return inWindow.map((point) => ({ ...point }))

  const selected = new Set<number>([0, inWindow.length - 1])
  for (const anchor of anchors) {
    const index = lastAtOrBefore(inWindow, anchor)
    if (index >= 0) selected.add(index)
  }
  if (selected.size > limit) throw new Error('Evidence anchors exceed point limit')
  for (let index = 0; index < limit && selected.size < limit; index += 1) {
    selected.add(Math.round((index * (inWindow.length - 1)) / (limit - 1)))
  }
  return [...selected]
    .sort((left, right) => left - right)
    .map((index) => ({ ...inWindow[index]! }))
}

export function compactRelatedPoints(
  points: readonly RelatedEvidencePoint[],
  start: number,
  end: number,
  limit = MAX_EVIDENCE_POINTS,
): RelatedEvidencePoint[] {
  const asPrimary = points.map((point) => ({ t: point.t, mid: point.price }))
  return compactPoints(asPrimary, start, end, limit).map((point) => ({
    t: point.t,
    price: point.mid,
  }))
}

function snapshotsEqual(
  stored: VerdictSnapshot | undefined,
  recomputed: VerdictSnapshot | undefined,
): boolean {
  return stored !== undefined && recomputed !== undefined && JSON.stringify(stored) === JSON.stringify(recomputed)
}

function sampleTimes(start: number, end: number, step: number): number[] {
  const result: number[] = []
  for (let time = start; time <= end; time += step) result.push(time)
  return result
}

function lastAtOrBefore(points: readonly EvidencePoint[], time: number): number {
  let low = 0
  let high = points.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (points[middle]!.t <= time) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

