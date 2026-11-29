import { describe, expect, it } from 'vitest'
import { LiveExecutorStub, PaperExecutor, paperPositionFromFill } from './executor.js'

const order = {
  callId: 'call-1',
  venue: 'polymarket' as const,
  tokenId: 'yes-token',
  side: 'YES' as const,
  stakeUsd: 20,
  limitPricePts: 41,
}

describe('trade executors', () => {
  it('fills a paper order at the current midpoint', async () => {
    const executor = new PaperExecutor(() => 41)

    await expect(executor.execute(order)).resolves.toEqual({
      status: 'filled',
      detail: 'paper YES $20 @ 41.0',
      fillPricePts: 41,
    })
    expect(paperPositionFromFill(order, 41)).toEqual({
      side: 'YES',
      stakeUsd: 20,
      entryPricePts: 41,
      shares: 20 / 0.41,
    })
  })

  it('prices a NO paper order from the current YES midpoint', async () => {
    const executor = new PaperExecutor(() => 41)
    await expect(executor.execute({ ...order, side: 'NO', limitPricePts: 59 })).resolves.toMatchObject({
      status: 'filled',
      fillPricePts: 59,
    })
  })

  it('rejects every live order', async () => {
    await expect(new LiveExecutorStub().execute(order)).resolves.toEqual({
      status: 'rejected',
      detail: 'live trading not enabled in this build',
    })
  })
})
