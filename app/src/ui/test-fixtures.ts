import type { CallCard } from '@pricedin/shared'

export function makeCall(): CallCard {
  return {
    callId: 'call-1',
    sessionId: 'session-1',
    saidAt: 1_000_000,
    quote: 'prepared to adjust the pace of runoff',
    event: 'Runoff guidance changed',
    expectedDirection: 'up',
    market: { marketId: 'market-1', question: 'Fed cut in Dec?', yesTokenId: 'yes-1' },
    windowEndsAt: 1_060_000,
    snapshot: {
      verdict: 'UNPRICED',
      priceAtQuote: 40,
      priceNow: 41.2,
      movePts: 1.2,
      noisePts: 1.5,
      z: 0.8,
      spreadPts: 1,
      final: false,
    },
  }
}
