import type { CallCard, ClaimSource } from '@pricedin/shared'
import { describe, expect, it } from 'vitest'
import { CallStore } from './store.js'

const NOW = 1_700_000_000_000
const unconfirmed: ClaimSource = {
  tier: 'UNCONFIRMED',
  kind: 'telegram_member',
  label: 'group member post',
  checkedAt: NOW,
}
const attributed: ClaimSource = {
  tier: 'ATTRIBUTED',
  kind: 'telegram_channel',
  label: '@source',
  checkedAt: NOW + 1,
}
const official: ClaimSource = {
  tier: 'OFFICIAL',
  kind: 'sec_filing',
  label: 'SEC 8-K 2026-11-28',
  checkedAt: NOW + 2,
}

const call: CallCard = {
  callId: 'group-call',
  sessionId: 'telegram-group',
  saidAt: NOW,
  quote: 'The filing was accepted.',
  event: 'Filing accepted',
  expectedDirection: 'up',
  market: { marketId: 'market', question: 'Will it be accepted?', yesTokenId: 'yes' },
  windowEndsAt: NOW + 60_000,
  snapshot: {
    verdict: 'UNPRICED',
    priceAtQuote: 40,
    priceNow: 40,
    movePts: 0,
    noisePts: 1,
    z: 0,
    spreadPts: 1,
    final: true,
  },
  claimSource: attributed,
}

describe('CallStore claim source upgrades', () => {
  it('raises both call records and never lowers either source', () => {
    const store = new CallStore(':memory:')
    try {
      store.saveCall(call)
      store.setTelegramGroupWatched({
        chatId: 'group',
        title: 'Group',
        watchedBy: 'admin',
        watchedAt: NOW,
      })
      store.saveGroupCall({
        callId: call.callId,
        chatId: 'group',
        sourceMessageId: 1,
        senderId: 'sender',
        senderDisplayName: 'Sender',
        messageText: call.quote,
        postedAt: NOW,
        beforeWindowStart: NOW - 60_000,
        initialVerdict: call.snapshot.verdict,
        claimSource: attributed,
      })
      store.saveEvidence({
        callId: call.callId,
        computedAt: NOW,
        verdictInputs: {
          saidAt: NOW,
          windowStart: NOW - 60_000,
          windowEnd: NOW,
          expectedDirection: 'up',
        },
        primary: {
          venue: 'polymarket',
          tokenId: call.market.yesTokenId,
          source: { url: 'https://clob.polymarket.com/prices-history', params: {} },
          points: [],
        },
        claimSource: attributed,
        recomputed: call.snapshot,
      })

      expect(store.updateClaimSource(call.callId, official)).toEqual(official)
      expect(store.getCall(call.callId)?.claimSource).toEqual(official)
      expect(store.getGroupCall(call.callId)?.claimSource).toEqual(official)
      expect(store.getEvidence(call.callId)?.claimSource).toEqual(official)

      expect(store.updateClaimSource(call.callId, unconfirmed)).toEqual(official)
      store.saveCall({ ...call, claimSource: unconfirmed })
      expect(store.getCall(call.callId)?.claimSource).toEqual(official)
      expect(store.getGroupCall(call.callId)?.claimSource).toEqual(official)
      expect(store.getEvidence(call.callId)?.claimSource).toEqual(official)
    } finally {
      store.close()
    }
  })

  it('persists impact fields added by live call updates', () => {
    const store = new CallStore(':memory:')
    const impact = {
      marketId: 'later', question: 'Will it happen later?', yesTokenId: 'later-yes',
      label: 'Happen later', impact: 0.7, relation: 'second_order' as const,
      reason: 'The first outcome affects the later one', snapshot: call.snapshot,
    }
    try {
      store.saveCall({ ...call, impact: 1 })
      store.updateCallSnapshot(call.callId, { ...call.snapshot, priceNow: 42 }, { impacts: [impact] })
      expect(store.getCall(call.callId)).toMatchObject({
        impact: 1,
        snapshot: { priceNow: 42 },
        impacts: [{ marketId: 'later', impact: 0.7 }],
      })
    } finally {
      store.close()
    }
  })
})
