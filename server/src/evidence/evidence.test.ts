import { computeVerdict, type CallCard, type TapePoint } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { beforePostSnapshot } from '../pricedin/metrics.js'
import { CallStore } from '../calls/store.js'
import {
  CLOB_HISTORY_URL,
  buildGroupEvidence,
  buildSessionEvidence,
  compactPoints,
  verifyEvidence,
} from './evidence.js'
import type { CallEvidence } from './types.js'

const START = 1_700_000_000_000
const points: TapePoint[] = Array.from({ length: 62 }, (_, index) => ({
  t: START - 600_000 + index * 10_000,
  mid: index < 61 ? 50 : 52,
  spread: 1,
}))

function liveCall(kind: 'live' | 'replay'): CallCard {
  const snapshot = computeVerdict({
    points,
    saidAt: START,
    now: START + 10_000,
    expectedDirection: 'up',
    windowEndsAt: START + 10_000,
  })!
  return {
    callId: `${kind}-call`,
    sessionId: kind,
    saidAt: START,
    quote: 'Rates will rise.',
    event: 'Rates rise',
    expectedDirection: 'up',
    market: { marketId: 'market', question: 'Will rates rise?', yesTokenId: 'token' },
    windowEndsAt: START + 10_000,
    snapshot,
  }
}

describe('call evidence', () => {
  it.each(['live', 'replay'] as const)('round-trips %s evidence through SQLite', (kind) => {
    const call = liveCall(kind)
    const evidence = buildSessionEvidence({
      call,
      computedAt: START + 10_000,
      points,
      source: { url: CLOB_HISTORY_URL, params: { market: 'token', fidelity: '1' } },
    })
    const store = new CallStore(':memory:')
    try {
      store.saveEvidence(evidence)
      expect(store.getEvidence(call.callId)).toEqual(evidence)
      expect(verifyEvidence(evidence).matches).toBe(true)
    } finally {
      store.close()
    }
  })

  it('round-trips and verifies group before-post evidence', () => {
    const window = { start: START - 60_000, end: START }
    const snapshot = beforePostSnapshot(points, window, 'up')!
    const call = { ...liveCall('live'), callId: 'group-call', saidAt: START, snapshot }
    const evidence = buildGroupEvidence({
      call,
      computedAt: START,
      windowStart: window.start,
      points,
      source: { url: CLOB_HISTORY_URL, params: { market: 'token' } },
    })
    const store = new CallStore(':memory:')
    try {
      store.saveEvidence(evidence)
      expect(store.getEvidence(call.callId)).toEqual(evidence)
      expect(verifyEvidence(evidence).matches).toBe(true)
    } finally {
      store.close()
    }
  })

  it('detects a tampered point', () => {
    const evidence = buildSessionEvidence({
      call: liveCall('live'),
      computedAt: START,
      points,
      source: { url: CLOB_HISTORY_URL, params: {} },
    })
    const tampered: CallEvidence = structuredClone(evidence)
    tampered.primary.points.at(-1)!.mid = 40
    expect(verifyEvidence(tampered).matches).toBe(false)
  })

  it('stores secondary impact lines with their own market tape', () => {
    const call = liveCall('live')
    const line = {
      marketId: 'later', question: 'Will rates rise later?', yesTokenId: 'later-token',
      label: 'Rates rise later', impact: 0.8, relation: 'second_order' as const,
      reason: 'The first move affects the later outcome', snapshot: call.snapshot,
    }
    call.impact = 1
    call.impacts = [line]
    const evidence = buildSessionEvidence({
      call,
      computedAt: START + 10_000,
      points,
      source: { url: CLOB_HISTORY_URL, params: { market: 'token' } },
      impactTapes: [{
        line,
        points,
        source: { url: CLOB_HISTORY_URL, params: { market: 'later-token' } },
      }],
    })

    expect(evidence.impacts).toEqual([expect.objectContaining({
      line: expect.objectContaining({ marketId: 'later', impact: 0.8 }),
      source: expect.objectContaining({ params: { market: 'later-token' } }),
      points: expect.any(Array),
    })])
  })

  it('keeps evidence bounded and inside the requested window', () => {
    const dense = Array.from({ length: 1_000 }, (_, t) => ({ t, mid: 50, spread: 1 }))
    const compacted = compactPoints(dense, 100, 900)
    expect(compacted).toHaveLength(600)
    expect(compacted[0]?.t).toBe(100)
    expect(compacted.at(-1)?.t).toBe(900)
  })

  it('preserves the exact verdict when a dense live tape is downsampled', () => {
    const dense = Array.from({ length: 6_601 }, (_, index) => ({
      t: START - 600_000 + index * 100,
      mid: 50 + Math.sin(index / 17),
      spread: 1,
    }))
    const call = liveCall('live')
    call.snapshot = computeVerdict({
      points: dense,
      saidAt: START,
      now: START + 10_000,
      expectedDirection: 'up',
      windowEndsAt: START + 10_000,
    })!
    const evidence = buildSessionEvidence({
      call,
      computedAt: START + 10_000,
      points: dense,
      source: { url: CLOB_HISTORY_URL, params: {} },
    })
    expect(evidence.primary.points.length).toBeLessThanOrEqual(600)
    expect(verifyEvidence(evidence).matches).toBe(true)
  })
})
