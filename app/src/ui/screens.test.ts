import { describe, expect, it } from 'vitest'
import type { CallCard } from '@pricedin/shared'
import {
  cardLayout,
  connectingLayout,
  holdFooter,
  listeningLayout,
  moveLine,
  pairLayout,
  relatedLine,
  relationTextColor,
  setupLayout,
  verdictLabel,
  verdictLine,
  verdictTextColor,
} from './screens.js'
import { makeCall } from './test-fixtures.js'

describe('card presentation', () => {
  it('maps verdicts to the required brightness', () => {
    expect(verdictTextColor('UNPRICED')).toBe(4)
    expect(verdictTextColor('AGAINST')).toBe(4)
    expect(verdictTextColor('PRICED_IN')).toBe(2)
    expect(verdictTextColor('PARTLY')).toBe(3)
    expect(verdictTextColor('ILLIQUID')).toBe(3)
  })

  it.each([
    ['UNPRICED', 'NOT MOVED YET'],
    ['PARTLY', 'PARTLY MOVED'],
    ['PRICED_IN', 'ALREADY MOVED'],
    ['AGAINST', 'MOVED AGAINST'],
    ['ILLIQUID', 'THIN MARKET'],
  ] as const)('renders %s as plain language', (verdict, label) => {
    expect(verdictLabel(verdict)).toBe(label)
  })

  it('fills the eight-step hold indicator over 800ms', () => {
    expect(holdFooter(0)).toBe('HOLD ────────')
    expect(holdFooter(450)).toBe('HOLD ━━━━────')
    expect(holdFooter(800)).toBe('HOLD ━━━━━━━━')
    expect(holdFooter(450, true)).toBe('hold to CONFIRM ━━━━────')
  })

  it('pre-truncates long quotes to the two-line budget', () => {
    const call = { ...makeCall(), quote: 'statement '.repeat(30) }
    const quote = cardLayout({ call, index: 0, count: 1, topic: 'Fed', remainingSeconds: 59, paperSide: 'YES' }).containers[1]
    expect(quote?.kind).toBe('text')
    if (quote?.kind === 'text') {
      expect(quote.content.split('\n')).toHaveLength(2)
      for (const line of quote.content.split('\n')) expect(Array.from(line).length).toBeLessThanOrEqual(59)
    }
  })

  it('keeps every card line within 59 characters', () => {
    const base = makeCall()
    const layout = cardLayout({
      call: {
        ...base,
        quote: 'A very long statement with enough words to occupy both available quote lines '.repeat(3),
        market: {
          ...base.market,
          question: 'Will a deliberately long market question still fit on the lens?',
          resolution: { decidedBy: 'official source', rule: 'rule', status: 'disputed' },
        },
        claimSource: { tier: 'OFFICIAL', kind: 'fed_transcript', label: 'federalreserve.gov transcript', checkedAt: 1 },
      },
      index: 18,
      count: 20,
      topic: 'A deliberately long session topic',
      remainingSeconds: 7,
      paperSide: 'YES',
      footer: 'A deliberately long receipt detail that must be truncated before it can overflow the footer line',
    })
    for (const container of layout.containers) {
      if (container.kind !== 'text') continue
      for (const line of container.content.split('\n')) expect(Array.from(line).length).toBeLessThanOrEqual(59)
    }
  })

  it('describes movement without z-score jargon', () => {
    const call = makeCall()
    expect(moveLine(call.snapshot, 42)).toBe('+1.2 pts · within normal wiggle ±1.5')
    expect(moveLine({ ...call.snapshot, movePts: 18, noisePts: 1 }, 20)).toBe('+18.0 pts in 40s · normal wiggle ±1.0')
    expect(moveLine(call.snapshot, 42)).not.toMatch(/\b(?:noise|z)\b/u)
  })

  it('shows the six-digit pairing command and pending-call marker', () => {
    const pairText = pairLayout({ code: '123456' }).containers.map((container) => (container.kind === 'text' ? container.content : '')).join(' ')
    expect(pairText).toContain('Send /pair 123456 to the Priced In? bot')

    const card = cardLayout({ call: makeCall(), index: 0, count: 2, topic: 'Fed', remainingSeconds: 59, paperSide: 'YES', newCallCount: 1 })
    expect(card.containers[0]).toMatchObject({ kind: 'text', content: expect.stringContaining('+1 new') })
    expect(card.menu).toEqual([
      { id: 1, name: 'Share to group' },
      { id: 2, name: 'Paper NO' },
      { id: 3, name: 'Mute market' },
      { id: 4, name: 'End session' },
    ])
  })

  it('clamps the virtual countdown and labels a frozen verdict final', () => {
    const live = cardLayout({
      call: makeCall(),
      index: 0,
      count: 1,
      topic: 'Fed',
      remainingSeconds: 155,
      paperSide: 'YES',
    })
    expect(live.containers[4]).toMatchObject({ kind: 'text', content: expect.stringContaining('60s') })

    const frozenCall = { ...makeCall(), snapshot: { ...makeCall().snapshot, final: true } }
    const frozen = cardLayout({
      call: frozenCall,
      index: 0,
      count: 1,
      topic: 'Fed',
      remainingSeconds: 23,
      paperSide: 'YES',
    })
    expect(frozen.containers[4]).toMatchObject({ kind: 'text', content: expect.stringContaining('FINAL') })
  })

  it('renders the first related verdict as a compact highlighted card line', () => {
    const base = makeCall()
    const related = {
      venue: 'hyperliquid' as const,
      symbol: 'BTC',
      label: 'BTC-PERP',
      link: 'related' as const,
      expectedDirection: 'down' as const,
      priceNow: 97_140.25,
      snapshot: {
        ...base.snapshot,
        priceAtQuote: 0,
        priceNow: 1,
        movePts: 1.2,
        noisePts: 2,
        z: 0.1,
      },
      relation: 'LAGS' as const,
    }
    const layout = cardLayout({
      call: { ...base, related: [related] },
      index: 0,
      count: 1,
      topic: 'Fed',
      remainingSeconds: 59,
      paperSide: 'YES',
    })

    expect(layout.containers).toHaveLength(7)
    expect(layout.containers[4]).toMatchObject({
      kind: 'text', name: 'cardRelated', color: 3,
      content: 'BTC-PERP 97,140 · +0.01% ▶ LAGS',
    })
    expect(layout.containers[5]).toMatchObject({ name: 'cardVerdict', color: 4 })
    expect(Array.from(relatedLine(related)).length).toBeLessThan(60)
    expect(relationTextColor('DIVERGES')).toBe(3)
    expect(relationTextColor('CONFIRMS')).toBe(2)
  })

  it('renders the primary and top two ranked impact lines within lens limits', () => {
    const base = makeCall()
    const impactSnapshot = { ...base.snapshot, priceAtQuote: 58, priceNow: 62, movePts: 4.1, verdict: 'PARTLY' as const }
    const layout = cardLayout({
      call: {
        ...base,
        impact: 1,
        impacts: [{
          marketId: 'march', question: 'Will rates be cut by March?', yesTokenId: 'march-yes',
          label: 'Rate cut by March', impact: 0.8, relation: 'second_order',
          reason: 'An earlier cut raises later-cut odds', snapshot: impactSnapshot,
        }],
        related: [{
          venue: 'hyperliquid', symbol: 'BTC', label: 'BTC-PERP', link: 'related',
          expectedDirection: 'up', priceNow: 97_140,
          snapshot: { ...base.snapshot, priceAtQuote: 0, priceNow: 0, movePts: 20, verdict: 'UNPRICED' },
          relation: 'LAGS', impact: 0.4,
        }],
      },
      index: 0,
      count: 1,
      topic: 'Fed',
      remainingSeconds: 60,
      paperSide: 'YES',
    })

    const impactLines = layout.containers.filter((container) =>
      container.kind === 'text' && container.name.startsWith('cardImpact'))
    expect(impactLines).toHaveLength(3)
    expect(impactLines[0]).toMatchObject({ content: expect.stringMatching(/\+1\.0.*NOT YET/u) })
    expect(impactLines[1]).toMatchObject({ content: expect.stringMatching(/Rate cut by March.*\+0\.8.*MOVED/u) })
    expect(impactLines[2]).toMatchObject({ content: expect.stringMatching(/BTC-PERP.*\+0\.4.*NOT YET/u) })
    for (const container of layout.containers) {
      if (container.kind !== 'text') continue
      for (const line of container.content.split('\n')) {
        expect(Array.from(line).length).toBeLessThanOrEqual(59)
        expect(line).not.toMatch(/[^\x20-\x7e●▶→±·…━─]/u)
      }
    }
  })

  it('keeps cards without impact fields on the legacy layout', () => {
    const layout = cardLayout({
      call: makeCall(), index: 0, count: 1, topic: 'Fed', remainingSeconds: 59, paperSide: 'YES',
    })
    expect(layout.containers.map((container) => container.name)).toEqual([
      'cardHeader', 'cardQuote', 'cardMarket', 'cardStats', 'cardVerdict', 'cardFooter',
    ])
  })
})

describe('lens glyph safety', () => {
  it('uses only printable ASCII and the supported G2 symbols', () => {
    const unsafe = { ...makeCall(), quote: '“Rates”—higher ✓', market: { ...makeCall().market, question: 'Cut ↪ now?' } }
    const layouts = [
      connectingLayout(),
      pairLayout({ code: '123456', detail: 'Waiting…' }),
      setupLayout([{ presetId: 'fed', label: 'Fed ✓ replay', mode: 'replay' }]),
      listeningLayout({ topic: 'Fed ⚠', elapsed: '00:10', micBar: '━───────', transcript: 'It’s live…' }),
      cardLayout({ call: unsafe, index: 0, count: 1, topic: 'Fed ✓', remainingSeconds: 59, paperSide: 'YES' }),
    ]
    const renderedStrings = layouts.flatMap((layout) => [
      ...layout.containers.flatMap((container) => container.kind === 'text' ? [container.content] : [...container.items]),
      ...(layout.menu?.map((item) => item.name) ?? []),
    ])
    for (const value of renderedStrings) {
      expect(value).not.toMatch(/[^\x20-\x7e\n●▶→±·…━─]/u)
      for (const line of value.split('\n')) expect(Array.from(line).length).toBeLessThanOrEqual(59)
    }
  })
})

describe('verdictLine source badge (lens font has no ✓ ↪ ⚠ glyphs)', () => {
  const base = makeCall()
  const at = (claimSource: CallCard['claimSource'], status?: 'open' | 'disputed') => verdictLine({
    ...base,
    ...(claimSource ? { claimSource } : {}),
    market: { ...base.market, ...(status ? { resolution: { decidedBy: 'x', rule: 'y', status } } : {}) },
  }, 'FINAL')

  it('uses words, not symbol marks', () => {
    const official = at({ tier: 'OFFICIAL', kind: 'fed_transcript', label: 'federalreserve.gov transcript', checkedAt: 1 })
    expect(official).toContain('OFFICIAL federalreserve.gov')
    expect(at({ tier: 'ATTRIBUTED', kind: 'telegram_channel', label: '@example_news', checkedAt: 1 })).toContain('via @example_news')
    expect(at(undefined)).toContain('unconfirmed')
    for (const line of [official, at(undefined, 'disputed')]) expect(line).not.toMatch(/[✓↪⚠]/u)
  })

  it('flags only disputed resolutions and stays within the lens width', () => {
    const line = at({ tier: 'OFFICIAL', kind: 'telegram_official', label: '@a_very_long_channel_name (official)', checkedAt: 1 }, 'disputed')
    expect(line).toContain('DISPUTED')
    expect(line).not.toContain('(official)')
    expect(Array.from(line).length).toBeLessThanOrEqual(59)
    expect(at(undefined, 'open')).not.toContain('DISPUTED')
  })
})

describe('lens text fixes found while recording the demo', () => {
  it('shortens Fed market questions for the lens', async () => {
    const { shortMarketLabel } = await import('./screens.js')
    expect(shortMarketLabel('Will the Fed increase interest rates by 25 bps after the July 2026 meeting?')).toBe('Fed hike 25 bps · Jul 2026')
    expect(shortMarketLabel('Will there be no change in Fed interest rates after the July 2026 meeting?')).toBe('Fed hold · Jul 2026')
    expect(shortMarketLabel('Will Drake headline the Pyramid Stage in 2027?')).toBe('Drake headline the Pyramid Stage in 2027')
  })

  it('maps vulgar fractions the G2 font lacks', async () => {
    const { sanitizeLensText } = await import('./layout.js')
    expect(sanitizeLensText('3½ to 3¾ percent')).toBe('3-1/2 to 3-3/4 percent')
  })
})

describe('pair screen bot name', () => {
  it('shows the bot username the server reports', async () => {
    const { pairLayout } = await import('./screens.js')
    const text = JSON.stringify(pairLayout({ code: '123456', botUsername: 'PriceInIndexerBot' }))
    expect(text).toContain('Send /pair 123456 to @PriceInIndexerBot')
  })
})

