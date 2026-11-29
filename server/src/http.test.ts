import { describe, expect, it } from 'vitest'
import { CallStore } from './calls/store.js'
import type { Config } from './config.js'
import { createHttpApp, PairCodeStore } from './http.js'

const testConfig: Config = Object.freeze({
  PORT: 8787,
  PUBLIC_ORIGIN: 'https://plugin.example',
  DEMO: true,
  ANTHROPIC_API_KEY: '',
  CLAUDE_MODEL: 'claude-opus-5-5',
  DEEPGRAM_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '',
  BROADCAST_DELAY_MS: 0,
})

describe('HTTP app', () => {
  it('reports health and only reflects configured CORS origins', async () => {
    const app = createHttpApp(testConfig)
    const response = await app.request('/api/health', {
      headers: { Origin: 'https://plugin.example' },
    })
    expect(await response.json()).toEqual({ ok: true, demo: true, version: '0.1.0' })
    expect(response.headers.get('access-control-allow-origin')).toBe('https://plugin.example')

    const denied = await app.request('/api/health', { headers: { Origin: 'https://other.example' } })
    expect(denied.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('creates six-digit codes that expire after ten minutes', async () => {
    let now = 1_000
    const codes = new PairCodeStore(() => now, () => 123_456)
    const app = createHttpApp(testConfig, codes)
    const response = await app.request('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: 'device-token-1' }),
    })
    expect(await response.json()).toEqual({ code: '123456', expiresAt: 601_000 })
    expect(codes.isValid('123456')).toBe(true)
    now += 600_001
    expect(codes.isValid('123456')).toBe(false)
  })

  it('persists the requesting device token for Telegram to consume once', async () => {
    const store = new CallStore(':memory:')
    try {
      const codes = new PairCodeStore(() => 1_000, () => 654_321, store)
      const app = createHttpApp(testConfig, codes)
      const response = await app.request('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceToken: 'device-token-2' }),
      })
      expect(response.status).toBe(200)
      expect(
        store.consumePairCode('654321', { chatId: 'group-1', label: 'Friends' }, 2_000),
      ).toMatchObject({ deviceToken: 'device-token-2' })
      expect(codes.isValid('654321')).toBe(false)
      expect(
        store.consumePairCode('654321', { chatId: 'group-2', label: 'Others' }, 2_000),
      ).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('returns public call evidence without pairing tokens or user ids, and 404s unknown calls', async () => {
    const store = new CallStore(':memory:')
    try {
      store.saveCall({
        callId: 'public-call',
        sessionId: 'session-1',
        saidAt: 1_700_000_000_000,
        quote: 'Rates will rise.',
        event: 'Rates rise',
        expectedDirection: 'up',
        market: { marketId: 'market-1', question: 'Will rates rise?', yesTokenId: 'public-token' },
        windowEndsAt: 1_700_000_060_000,
        snapshot: {
          verdict: 'UNPRICED', priceAtQuote: 50, priceNow: 50, movePts: 0,
          noisePts: 0.5, z: 0, spreadPts: 1, final: true,
        },
      })
      store.saveEvidence({
        callId: 'public-call',
        computedAt: 1_700_000_060_000,
        verdictInputs: {
          saidAt: 1_700_000_000_000,
          windowStart: 1_700_000_000_000,
          windowEnd: 1_700_000_060_000,
          expectedDirection: 'up',
        },
        primary: {
          venue: 'polymarket',
          tokenId: 'public-token',
          source: {
            url: 'https://clob.polymarket.com/prices-history',
            params: { market: 'public-token', fidelity: '1' },
          },
          points: [{ t: 1_700_000_000_000, mid: 50, spread: 1 }],
        },
      })
      store.createPairCode({ code: '123456', deviceToken: 'private-device-token', expiresAt: 9_999 })
      store.consumePairCode('123456', { chatId: 'private-chat-id', label: 'Private chat' }, 1_000)
      store.saveTelegramStance({
        callId: 'public-call',
        chatId: 'private-chat-id',
        userId: 'private-user-id',
        displayName: 'Private User',
        stance: 'called',
      }, 1_000)
      const app = createHttpApp(testConfig, new PairCodeStore(), store)

      const found = await app.request('/calls/public-call/evidence')
      const body = await found.text()
      expect(found.status).toBe(200)
      expect(JSON.parse(body)).toMatchObject({ callId: 'public-call' })
      expect(body).not.toContain('private-device-token')
      expect(body).not.toContain('private-user-id')

      const missing = await app.request('/calls/missing/evidence')
      expect(missing.status).toBe(404)
      expect(await missing.json()).toEqual({ error: 'Call evidence not found' })
    } finally {
      store.close()
    }
  })
})
