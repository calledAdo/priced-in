import { describe, expect, it } from 'vitest'
import { cardLayout, connectingLayout, listeningLayout, pairLayout, setupLayout } from './screens.js'
import { layoutSignature, truncate, validateLayout, type Layout } from './layout.js'
import type { Preset } from '@pricedin/shared'
import { makeCall } from './test-fixtures.js'

const presets: Preset[] = [{ presetId: 'fed', label: 'Fed press conference', mode: 'replay' }]

describe('G2 layouts', () => {
  it('keeps every screen within native container limits with one capture target', () => {
    const layouts = [
      connectingLayout(),
      pairLayout(),
      setupLayout(presets),
      listeningLayout({ topic: 'Fed', elapsed: '00:10', micBar: '─'.repeat(8), transcript: 'Hello' }),
      cardLayout({ call: makeCall(), index: 0, count: 1, topic: 'Fed', remainingSeconds: 59, paperSide: 'YES' }),
    ]
    for (const layout of layouts) {
      expect(() => validateLayout(layout)).not.toThrow()
      expect(layout.containers.filter((container) => container.capture)).toHaveLength(1)
      expect(layout.containers.length).toBeLessThanOrEqual(8)
    }
  })

  it('truncates by Unicode code point and marks the truncation', () => {
    expect(truncate('████', 3)).toBe('██…')
  })

  it('rejects oversized content and multiple capture targets', () => {
    const base = connectingLayout()
    const invalid: Layout = {
      ...base,
      containers: base.containers.map((container) => ({ ...container, capture: true })),
    }
    expect(() => validateLayout(invalid)).toThrow('exactly one')

    const oversized: Layout = {
      key: 'oversized',
      containers: [{ kind: 'text', id: 1, name: 'tooLong', x: 0, y: 0, width: 10, height: 10, capture: true, color: 4, content: 'x'.repeat(1_001) }],
    }
    expect(() => validateLayout(oversized)).toThrow('too long')
  })

  it('treats text changes as the same layout but list changes as a rebuild', () => {
    const first = listeningLayout({ topic: 'Fed', elapsed: '00:01', micBar: '─'.repeat(8), transcript: 'one' })
    const second = listeningLayout({ topic: 'Fed', elapsed: '00:02', micBar: `━${'─'.repeat(7)}`, transcript: 'two' })
    expect(layoutSignature(first)).toBe(layoutSignature(second))
    expect(layoutSignature(setupLayout(presets))).not.toBe(
      layoutSignature(setupLayout([{ ...presets[0]!, label: 'Different' }])),
    )
  })

  it('keeps related card ticks on the text-upgrade path', () => {
    const base = makeCall()
    const makeRelated = (priceNow: number) => ({
      venue: 'hyperliquid' as const,
      symbol: 'BTC',
      label: 'BTC-PERP',
      link: 'related' as const,
      expectedDirection: 'down' as const,
      priceNow,
      snapshot: { ...base.snapshot, movePts: 1, z: 0.5 },
      relation: 'QUIET' as const,
    })
    const first = cardLayout({
      call: { ...base, related: [makeRelated(97_100)] },
      index: 0, count: 1, topic: 'Fed', remainingSeconds: 59, paperSide: 'YES',
    })
    const second = cardLayout({
      call: { ...base, related: [makeRelated(97_200)] },
      index: 0, count: 1, topic: 'Fed', remainingSeconds: 58, paperSide: 'YES',
    })
    expect(() => validateLayout(first)).not.toThrow()
    expect(first.containers).toHaveLength(7)
    expect(layoutSignature(first)).toBe(layoutSignature(second))
  })
})

