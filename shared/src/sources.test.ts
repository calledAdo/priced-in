import { describe, expect, it } from 'vitest'
import type { ClaimSource } from './protocol.js'
import { raiseClaimSource, resolutionFlag, sourceBadge } from './sources.js'

const source = (tier: ClaimSource['tier'], label: string): ClaimSource => ({ tier, kind: 'none', label, checkedAt: 1 })

describe('raiseClaimSource', () => {
  it('only ever raises the tier', () => {
    const official = source('OFFICIAL', 'federalreserve.gov')
    const attributed = source('ATTRIBUTED', '@chan')
    expect(raiseClaimSource(undefined, attributed)).toBe(attributed)
    expect(raiseClaimSource(attributed, official)).toBe(official)
    expect(raiseClaimSource(official, attributed)).toBe(official)
    expect(raiseClaimSource(official, undefined)).toBe(official)
  })
  it('keeps the first evidence on a tie', () => {
    const first = source('ATTRIBUTED', 'first')
    expect(raiseClaimSource(first, source('ATTRIBUTED', 'second'))).toBe(first)
  })
})

describe('badges', () => {
  it('renders tier marks', () => {
    expect(sourceBadge(undefined)).toBe('? unconfirmed')
    expect(sourceBadge(source('OFFICIAL', 'federalreserve.gov 14:00'))).toBe('✓ federalreserve.gov 14:00')
    expect(sourceBadge(source('ATTRIBUTED', '@WatcherGuru'))).toBe('↪ @WatcherGuru')
  })
  it('flags disputed resolutions', () => {
    expect(resolutionFlag({ decidedBy: 'x', rule: 'y', status: 'disputed' })).toBe('⚠ disputed')
    expect(resolutionFlag({ decidedBy: 'x', rule: 'y', status: 'open' })).toBe('')
    expect(resolutionFlag(undefined)).toBe('')
  })
})
