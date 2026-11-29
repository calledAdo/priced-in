import type { TapePoint } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRE_POST_MS,
  FORWARDED_WINDOW_CAP_MS,
  GROUP_NOISE_LOOKBACK_MS,
  beforePostSnapshot,
  beforePostWindow,
  horizonScaledNoise,
} from './metrics.js'

const MINUTE = 60_000

describe('group-check metrics', () => {
  it('scales one-minute noise by the square root of the horizon', () => {
    const start = 10 * GROUP_NOISE_LOOKBACK_MS
    const points: TapePoint[] = []
    for (let index = 0; index <= 360; index += 1) {
      points.push({
        t: start - GROUP_NOISE_LOOKBACK_MS + index * MINUTE,
        mid: 50 + (index % 2),
        spread: 1,
      })
    }

    const oneMinute = horizonScaledNoise(points, start, MINUTE)
    const oneHour = horizonScaledNoise(points, start, 60 * MINUTE)

    expect(oneMinute).toBeGreaterThan(0.5)
    expect(oneHour / oneMinute).toBeCloseTo(Math.sqrt(60), 8)
  })

  it('uses the configured pre-post window for fresh posts', () => {
    const postedAt = 20 * 60 * MINUTE
    expect(beforePostWindow(postedAt, undefined)).toEqual({
      start: postedAt - DEFAULT_PRE_POST_MS,
      end: postedAt,
    })
    expect(beforePostWindow(postedAt, undefined, 30 * MINUTE)).toEqual({
      start: postedAt - 30 * MINUTE,
      end: postedAt,
    })
  })

  it('starts forwarded windows at the original post and caps them at 24 hours', () => {
    const postedAt = 30 * FORWARDED_WINDOW_CAP_MS
    expect(beforePostWindow(postedAt, postedAt - 3 * 60 * MINUTE)).toEqual({
      start: postedAt - 3 * 60 * MINUTE,
      end: postedAt,
    })
    expect(beforePostWindow(postedAt, postedAt - 30 * 60 * MINUTE)).toEqual({
      start: postedAt - FORWARDED_WINDOW_CAP_MS,
      end: postedAt,
    })
  })

  it('uses the window endpoints for the frozen before-post verdict', () => {
    const end = 10 * GROUP_NOISE_LOOKBACK_MS
    const window = beforePostWindow(end, undefined)
    const points: TapePoint[] = [
      { t: window.start - GROUP_NOISE_LOOKBACK_MS, mid: 40, spread: 1 },
      { t: window.start, mid: 40, spread: 1 },
      { t: end, mid: 44, spread: 1 },
    ]

    expect(beforePostSnapshot(points, window, 'up')).toMatchObject({
      priceAtQuote: 40,
      priceNow: 44,
      movePts: 4,
      verdict: 'PRICED_IN',
      final: true,
    })
  })
})
