import type { CallCard } from '@pricedin/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiClient, AiCompletionInput } from '../ai/types.js'
import { CallStore } from '../calls/store.js'
import { escapeHtml } from './bot.js'
import {
  ShareService,
  fallbackShareLine,
  type SharePublisher,
} from './share.js'

const NOW = 1_700_000_000_000
const call: CallCard = {
  callId: 'call-1',
  sessionId: 'session-1',
  saidAt: NOW,
  quote: 'We are prepared to adjust the pace of runoff.',
  event: 'Runoff pace may change',
  expectedDirection: 'up',
  market: {
    marketId: 'market-1',
    question: 'Will the Fed cut rates in December?',
    yesTokenId: 'yes-1',
    resolution: {
      decidedBy: 'Federal Reserve announcement',
      rule: 'An official announcement decides.',
      status: 'open',
    },
  },
  windowEndsAt: NOW + 60_000,
  snapshot: {
    verdict: 'UNPRICED',
    priceAtQuote: 40,
    priceNow: 41,
    movePts: 1,
    noisePts: 1.5,
    z: 0.67,
    spreadPts: 1,
    final: false,
  },
  claimSource: {
    tier: 'ATTRIBUTED',
    kind: 'telegram_channel',
    label: '@fedwatcher',
    checkedAt: NOW,
  },
}

class FakePublisher implements SharePublisher {
  readonly sent: Array<{ chatId: string; text: string }> = []

  async publish(chatId: string, text: string): Promise<void> {
    this.sent.push({ chatId, text })
  }
}

class ResultAi implements AiClient {
  constructor(private readonly result: unknown, private readonly error?: Error) {}

  async completeJson<T>(_input: AiCompletionInput<T>): Promise<T | null> {
    if (this.error) throw this.error
    return this.result as T | null
  }
}

describe('ShareService', () => {
  let store: CallStore | undefined

  afterEach(() => store?.close())

  function setup(aiClient?: AiClient): { service: ShareService; publisher: FakePublisher } {
    store = new CallStore(':memory:')
    store.saveCall(call)
    const publisher = new FakePublisher()
    return {
      publisher,
      service: new ShareService({
        store,
        publisher,
        aiClient,
        aiTimeoutMs: 100,
        deviceToken: () => 'device-1',
        now: () => NOW,
        reportError: () => undefined,
      }),
    }
  }

  function pair(): void {
    store!.createPairCode({ code: '123456', deviceToken: 'device-1', expiresAt: NOW + 1_000 })
    store!.consumePairCode('123456', { chatId: 'chat-1', label: 'Macro Desk' }, NOW)
  }

  it('rejects an unpaired device', async () => {
    const { service, publisher } = setup()
    await expect(service.share(request('share-key-1'))).resolves.toMatchObject({
      status: 'rejected',
      detail: 'pair Telegram first',
    })
    expect(publisher.sent).toHaveLength(0)
  })

  it('uses the deterministic template when an AI draft is invalid', async () => {
    const { service, publisher } = setup(new ResultAi({ line: 'Read https://example.com now' }))
    pair()

    await expect(service.share(request('share-key-2'))).resolves.toMatchObject({
      status: 'ok',
      detail: 'shared to Macro Desk',
    })
    expect(publisher.sent[0]?.text).toContain(escapeHtml(fallbackShareLine(call)))
    expect(publisher.sent[0]?.text).toContain('source: <b>')
    expect(publisher.sent[0]?.text).toContain('decided by:')
    expect(publisher.sent[0]?.text).toContain('info, not advice')
  })

  it('uses the deterministic template when AI drafting throws', async () => {
    const reportError = vi.fn()
    const { publisher } = setup()
    pair()
    const service = new ShareService({
      store: store!,
      publisher,
      aiClient: new ResultAi(null, new Error('provider down')),
      aiTimeoutMs: 100,
      deviceToken: () => 'device-1',
      now: () => NOW,
      reportError,
    })

    await service.share(request('share-key-3'))
    expect(publisher.sent[0]?.text).toContain(escapeHtml(fallbackShareLine(call)))
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'AI share draft failed at provider (Error)' }),
    )
  })

  it('is idempotent by key and permits at most one share per call', async () => {
    const { service, publisher } = setup(new ResultAi({ line: 'Neutral market update.' }))
    pair()
    const first = await service.share(request('share-key-4'))
    const duplicate = await service.share(request('share-key-4'))
    const secondKey = await service.share(request('share-key-5'))

    expect(first.status).toBe('ok')
    expect(duplicate).toMatchObject({ status: 'duplicate', detail: first.detail })
    expect(secondKey).toMatchObject({ status: 'rejected', detail: 'call already shared' })
    expect(publisher.sent).toHaveLength(1)
  })

  it('publishes only once for concurrent retries', async () => {
    const { service, publisher } = setup()
    pair()
    const action = request('share-race-key')
    const [first, second] = await Promise.all([service.share(action), service.share(action)])

    expect([first.status, second.status].sort()).toEqual(['duplicate', 'ok'])
    expect(publisher.sent).toHaveLength(1)
  })

  it('limits a device to ten successful shares per hour', async () => {
    const { service, publisher } = setup()
    pair()
    for (let index = 0; index < 10; index += 1) {
      const next = { ...call, callId: `rate-call-${index}` }
      store!.saveCall(next)
      const result = await service.share({
        callId: next.callId,
        action: 'share',
        idempotencyKey: `rate-share-key-${index}`,
      })
      expect(result.status).toBe('ok')
    }
    const finalCall = { ...call, callId: 'rate-call-final' }
    store!.saveCall(finalCall)
    await expect(service.share({
      callId: finalCall.callId,
      action: 'share',
      idempotencyKey: 'rate-share-key-final',
    })).resolves.toMatchObject({ status: 'rejected', detail: 'share rate limit reached' })
    expect(publisher.sent).toHaveLength(10)
  })
})

function request(idempotencyKey: string) {
  return { callId: call.callId, action: 'share' as const, idempotencyKey }
}
