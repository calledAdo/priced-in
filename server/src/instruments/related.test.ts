import { describe, expect, it } from 'vitest'
import { relatedInstruments } from './related.js'

const input = {
  quote: 'A material statement.',
  event: 'Market implication',
  expectedDirection: 'up' as const,
}

describe('relatedInstruments', () => {
  it('maps asset aliases and mirrors bullish outcomes with the market direction', () => {
    expect(relatedInstruments({ ...input, question: 'Will Bitcoin trade above $100,000?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', link: 'should_move', expectedDirection: 'up' }),
    ])
    expect(relatedInstruments({
      ...input,
      question: 'Will the Ethereum ETF be approved?',
      expectedDirection: 'down',
    })).toEqual([
      expect.objectContaining({ symbol: 'ETH', expectedDirection: 'down' }),
    ])
  })

  it('mirrors bearish asset outcomes and limits multi-asset claims to two', () => {
    expect(relatedInstruments({ ...input, question: 'Will BTC fall below $50,000?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'down' }),
    ])
    expect(relatedInstruments({
      ...input,
      question: 'Will crypto rise?',
      quote: 'Ethereum, Solana and XRP will rise together.',
    }).map(({ symbol }) => symbol)).toEqual(['ETH', 'SOL'])
  })

  it('maps hawkish and dovish macro outcomes to BTC', () => {
    expect(relatedInstruments({ ...input, question: 'Will the Fed hike interest rates?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', link: 'related', expectedDirection: 'down' }),
    ])
    expect(relatedInstruments({
      ...input,
      question: 'Will the Fed hike interest rates?',
      expectedDirection: 'down',
    })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'up' }),
    ])
    expect(relatedInstruments({ ...input, question: 'Will the Fed cut interest rates?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'up' }),
    ])
    expect(relatedInstruments({
      ...input,
      question: 'Will the Fed cut interest rates?',
      expectedDirection: 'down',
    })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'down' }),
    ])
    expect(relatedInstruments({ ...input, question: 'Will CPI inflation be above 4%?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'down' }),
    ])
    expect(relatedInstruments({ ...input, question: 'Will a Fed cut become less likely?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'down' }),
    ])
    expect(relatedInstruments({ ...input, question: 'Will inflation fall below 2%?' })).toEqual([
      expect.objectContaining({ symbol: 'BTC', expectedDirection: 'up' }),
    ])
  })

  it('skips ambiguous no-change and unclear asset markets', () => {
    expect(relatedInstruments({ ...input, question: 'Will there be no change in Fed rates?' })).toEqual([])
    expect(relatedInstruments({ ...input, question: 'What will happen to Dogecoin?' })).toEqual([])
    expect(relatedInstruments({ ...input, question: 'Will Arsenal win the league?' })).toEqual([])
  })

  it('prefers a directly named asset over a looser macro link', () => {
    expect(relatedInstruments({
      ...input,
      question: 'Will BTC rise after the Fed cuts rates?',
    })).toEqual([
      expect.objectContaining({ symbol: 'BTC', link: 'should_move', expectedDirection: 'up' }),
    ])
  })
})
