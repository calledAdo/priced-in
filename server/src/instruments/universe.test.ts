import { describe, expect, it, vi } from 'vitest'
import { HyperliquidUniverse } from './universe.js'

describe('HyperliquidUniverse', () => {
  it('loads meta symbols and caches them for one hour', async () => {
    let now = 1_000
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      universe: [{ name: 'BTC' }, { name: 'SOL' }],
    }))
    const universe = new HyperliquidUniverse({ fetch: fetchImpl, now: () => now })

    await expect(universe.symbols()).resolves.toEqual(new Set(['BTC', 'SOL']))
    now += 59 * 60_000
    await universe.symbols()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 2 * 60_000
    await universe.symbols()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})
