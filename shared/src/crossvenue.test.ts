import { describe, expect, it } from 'vitest'
import { crossVenueRelation, toBpsTape, withNoiseFloor } from './crossvenue.js'
import { computeVerdict } from './verdict.js'
import type { VerdictSnapshot } from './protocol.js'

const snap = (z: number): VerdictSnapshot => ({
  verdict: 'UNPRICED', priceAtQuote: 0, priceNow: 0, movePts: 0, noisePts: 1, z, spreadPts: 0, final: false,
})

describe('crossVenueRelation', () => {
  it('classifies the five relations', () => {
    expect(crossVenueRelation(snap(0.2), snap(-0.5))).toBe('QUIET')
    expect(crossVenueRelation(snap(3), snap(0.1))).toBe('LAGS')
    expect(crossVenueRelation(snap(0), snap(2))).toBe('LEADS')
    expect(crossVenueRelation(snap(2), snap(1.2))).toBe('CONFIRMS')
    expect(crossVenueRelation(snap(-2), snap(-1.5))).toBe('CONFIRMS')
    expect(crossVenueRelation(snap(2), snap(-1.1))).toBe('DIVERGES')
  })
})

describe('bps tapes', () => {
  it('runs computeVerdict on log-price bps and applies the bps noise floor', () => {
    const t0 = 1_000_000
    const raw = Array.from({ length: 80 }, (_, i) => ({ t: t0 + i * 10_000, price: 100_000 }))
    raw.push({ t: t0 + 80 * 10_000, price: 100_100 }) // +10 bps
    const tape = toBpsTape(raw, 100_000)
    const saidAt = t0 + 79 * 10_000
    const v = computeVerdict({ points: tape, saidAt, now: saidAt + 20_000, expectedDirection: 'up', windowEndsAt: saidAt + 60_000 })!
    expect(v.movePts).toBeCloseTo(10, 0)
    expect(v.noisePts).toBe(0.5)
    const floored = withNoiseFloor(v)
    expect(floored.noisePts).toBe(2)
    expect(floored.z).toBeCloseTo(5, 0)
    expect(floored.verdict).toBe('PRICED_IN')
  })
  it('rejects a non-positive reference price', () => {
    expect(() => toBpsTape([{ t: 0, price: 1 }], 0)).toThrow()
  })
})
