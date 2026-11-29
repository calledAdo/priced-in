import type { ClaimSource } from '@pricedin/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CompositeConfirmer } from './composite.js'
import type { ClaimConfirmer, ClaimContext } from './types.js'

afterEach(() => vi.useRealTimers())

const context: ClaimContext = { text: 'claim', quote: 'claim', saidAt: 1, marketQuestion: 'market', mode: 'live' }

describe('CompositeConfirmer', () => {
  it('folds concurrent results upward within one total 1.5 second budget', async () => {
    vi.useFakeTimers()
    const attributed = source('ATTRIBUTED')
    const composite = new CompositeConfirmer([
      confirmer('fast', async () => attributed),
      confirmer('hung', () => new Promise(() => undefined)),
    ])
    const pending = composite.confirm(context)
    await vi.advanceTimersByTimeAsync(1_499)
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toEqual(attributed)
  })

  it('reports each failing confirmer once and continues with successful evidence', async () => {
    const errors: Error[] = []
    const composite = new CompositeConfirmer([
      confirmer('broken', async () => { throw new Error('offline') }),
      confirmer('official', async () => source('OFFICIAL')),
    ], (error) => errors.push(error))
    await expect(composite.confirm(context)).resolves.toMatchObject({ tier: 'OFFICIAL' })
    await expect(composite.confirm(context)).resolves.toMatchObject({ tier: 'OFFICIAL' })
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toContain('broken confirmer failed')
  })
})

function confirmer(name: string, confirm: ClaimConfirmer['confirm']): ClaimConfirmer {
  return { name, confirm }
}

function source(tier: ClaimSource['tier']): ClaimSource {
  return { tier, kind: tier === 'OFFICIAL' ? 'fed_feed' : 'fomc_calendar', label: tier, checkedAt: 1 }
}
