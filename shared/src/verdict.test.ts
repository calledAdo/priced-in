import { describe, expect, it } from 'vitest'
import { classify, computeVerdict, midAt, noisePts, NOISE_FLOOR_PTS, type TapePoint } from './verdict.js'

const T0 = 1_800_000_000_000
const flat = (from: number, to: number, mid: number, spread = 1): TapePoint[] => {
  const out: TapePoint[] = []
  for (let t = from; t <= to; t += 1000) out.push({ t, mid, spread })
  return out
}

describe('midAt', () => {
  const pts: TapePoint[] = [
    { t: 10, mid: 1, spread: 1 },
    { t: 20, mid: 2, spread: 1 },
    { t: 30, mid: 3, spread: 1 },
  ]
  it('returns the last point at or before t', () => {
    expect(midAt(pts, 25)?.mid).toBe(2)
    expect(midAt(pts, 30)?.mid).toBe(3)
    expect(midAt(pts, 99)?.mid).toBe(3)
  })
  it('returns undefined before the tape starts', () => {
    expect(midAt(pts, 5)).toBeUndefined()
  })
})

describe('noisePts', () => {
  it('floors a flat market', () => {
    expect(noisePts(flat(T0 - 700_000, T0, 40), T0)).toBe(NOISE_FLOOR_PTS)
  })
  it('measures a choppy market', () => {
    const pts: TapePoint[] = []
    for (let i = 0; i <= 600; i++) pts.push({ t: T0 - 600_000 + i * 1000, mid: 40 + (Math.floor(i / 10) % 2 ? 2 : -2), spread: 1 })
    expect(noisePts(pts, T0)).toBeGreaterThan(3)
  })
})

describe('classify', () => {
  it('maps z to verdicts', () => {
    expect(classify(0.2, 1)).toBe('UNPRICED')
    expect(classify(1.5, 1)).toBe('PARTLY')
    expect(classify(3, 1)).toBe('PRICED_IN')
    expect(classify(-2, 1)).toBe('AGAINST')
  })
  it('wide spread wins over everything', () => {
    expect(classify(5, 3.5)).toBe('ILLIQUID')
  })
})

describe('computeVerdict', () => {
  const saidAt = T0
  const base = flat(T0 - 700_000, T0, 40)
  it('UNPRICED when the market has not moved after the quote', () => {
    const v = computeVerdict({ points: [...base, ...flat(T0 + 1000, T0 + 30_000, 40.2)], saidAt, now: T0 + 30_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })
    expect(v?.verdict).toBe('UNPRICED')
    expect(v?.final).toBe(false)
  })
  it('PRICED_IN when it already jumped in the expected direction', () => {
    const v = computeVerdict({ points: [...base, ...flat(T0 + 1000, T0 + 30_000, 46)], saidAt, now: T0 + 30_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })
    expect(v?.verdict).toBe('PRICED_IN')
    expect(v?.movePts).toBe(6)
  })
  it('direction down flips the sign', () => {
    const v = computeVerdict({ points: [...base, ...flat(T0 + 1000, T0 + 30_000, 34)], saidAt, now: T0 + 30_000, expectedDirection: 'down', windowEndsAt: T0 + 60_000 })
    expect(v?.verdict).toBe('PRICED_IN')
  })
  it('AGAINST when it moved the other way', () => {
    const v = computeVerdict({ points: [...base, ...flat(T0 + 1000, T0 + 30_000, 37)], saidAt, now: T0 + 30_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })
    expect(v?.verdict).toBe('AGAINST')
  })
  it('broadcast delay measures from earlier, catching moves that happened before you heard it', () => {
    const pts = [...flat(T0 - 700_000, T0 - 6000, 40), ...flat(T0 - 5000, T0 + 30_000, 46)]
    const noDelay = computeVerdict({ points: pts, saidAt, now: T0 + 30_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })
    const withDelay = computeVerdict({ points: pts, saidAt, now: T0 + 30_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000, broadcastDelayMs: 7000 })
    expect(noDelay?.verdict).toBe('UNPRICED')
    expect(withDelay?.verdict).toBe('PRICED_IN')
  })
  it('freezes at the window end', () => {
    const pts = [...base, ...flat(T0 + 1000, T0 + 120_000, 40)]
    const v = computeVerdict({ points: pts, saidAt, now: T0 + 90_000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })
    expect(v?.final).toBe(true)
  })
  it('undefined without a price at the quote time', () => {
    expect(computeVerdict({ points: flat(T0 + 1000, T0 + 5000, 40), saidAt, now: T0 + 5000, expectedDirection: 'up', windowEndsAt: T0 + 60_000 })).toBeUndefined()
  })
})
