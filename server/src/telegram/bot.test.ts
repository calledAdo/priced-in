import type { CallCard } from '@pricedin/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CallStore } from '../calls/store.js'
import {
  buildCallbackData,
  createTelegramBot,
  escapeHtml,
  parseCallbackData,
  PerChatQueue,
  renderCallCard,
  renderLeaderboard,
  TelegramBotService,
  type QueueClock,
  type TelegramSender,
} from './bot.js'

const NOW = 1_700_000_000_000

const call: CallCard = {
  callId: 'call-1',
  sessionId: 'session-1',
  saidAt: NOW,
  quote: '<Rates & "inflation">',
  event: 'Rate update',
  expectedDirection: 'up',
  market: { marketId: 'market-1', question: 'Will A & B be <done>?', yesTokenId: 'yes-1' },
  windowEndsAt: NOW + 60_000,
  snapshot: {
    verdict: 'UNPRICED',
    priceAtQuote: 41,
    priceNow: 41,
    movePts: 0,
    noisePts: 1,
    z: 0,
    spreadPts: 1,
    final: false,
  },
}

class FakeSender implements TelegramSender {
  readonly sent: Array<{ chatId: string; text: string }> = []
  readonly edited: Array<{ chatId: string; messageId: number; text: string }> = []
  readonly answers: Array<{ id: string; text?: string }> = []

  async sendMessage(chatId: string, text: string): Promise<{ message_id: number }> {
    this.sent.push({ chatId, text })
    return { message_id: this.sent.length }
  }

  async editMessageText(chatId: string, messageId: number, text: string): Promise<void> {
    this.edited.push({ chatId, messageId, text })
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    this.answers.push({ id, text })
  }
}

function immediateQueue(): PerChatQueue {
  let now = 0
  const clock: QueueClock = {
    now: () => (now += 1_000),
    setTimeout: (callback) => {
      callback()
      return 0 as unknown as ReturnType<typeof setTimeout>
    },
  }
  return new PerChatQueue(clock)
}

describe('Telegram HTML and callbacks', () => {
  it('escapes all HTML-sensitive model and user text', () => {
    expect(escapeHtml(`<tag a="x">Tom's & Co</tag>`)).toBe(
      '&lt;tag a=&quot;x&quot;&gt;Tom&#39;s &amp; Co&lt;/tag&gt;',
    )
    const rendered = renderCallCard(call)
    expect(rendered).toContain('&lt;Rates &amp; &quot;inflation&quot;&gt;')
    expect(rendered).toContain('Will A &amp; B be &lt;done&gt;?')
    expect(rendered).not.toContain('<Rates')
  })

  it('round-trips valid callback data and rejects malformed or oversized data', () => {
    const data = buildCallbackData('called', '550e8400-e29b-41d4-a716-446655440000')
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64)
    expect(parseCallbackData(data)).toEqual({
      stance: 'called',
      callId: '550e8400-e29b-41d4-a716-446655440000',
    })
    expect(parseCallbackData('stance:maybe:call-1')).toBeUndefined()
    expect(() => buildCallbackData('skip', 'x'.repeat(60))).toThrow(/64 bytes/)
  })

  it('renders a fixed-width escaped leaderboard', () => {
    const rendered = renderLeaderboard([
      { displayName: '<Admin>', points: 3, calls: 2, hits: 1 },
    ])
    expect(rendered).toContain('<pre>')
    expect(rendered).toContain('&lt;Admin&gt;')
    expect(rendered).toContain('50%')
  })
})

describe('PerChatQueue', () => {
  it('spaces operations for one chat by at least one second', async () => {
    let now = NOW
    const pending: Array<{ at: number; callback: () => void }> = []
    const clock: QueueClock = {
      now: () => now,
      setTimeout: (callback, delayMs) => {
        pending.push({ at: now + delayMs, callback })
        return pending.length as unknown as ReturnType<typeof setTimeout>
      },
    }
    const advanceTo = async (target: number): Promise<void> => {
      now = target
      for (const timer of pending.filter(({ at }) => at <= now)) timer.callback()
      await Promise.resolve()
    }
    const queue = new PerChatQueue(clock)
    const calledAt: number[] = []
    const first = queue.enqueue('chat-1', async () => calledAt.push(clock.now()))
    const second = queue.enqueue('chat-1', async () => calledAt.push(clock.now()))
    await first
    await Promise.resolve()
    expect(calledAt).toEqual([NOW])
    await advanceTo(NOW + 999)
    expect(calledAt).toHaveLength(1)
    await advanceTo(NOW + 1_000)
    await second
    expect(calledAt).toEqual([NOW, NOW + 1_000])
  })
})

describe('TelegramBotService', () => {
  let store: CallStore | undefined

  afterEach(() => store?.close())

  it('disables cleanly and logs why when no token is configured', async () => {
    store = new CallStore(':memory:')
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const bot = createTelegramBot({ token: '', store })
      bot.start()
      await bot.stop()
      expect(bot.enabled).toBe(false)
      expect(log).toHaveBeenCalledWith('Telegram bot disabled: TELEGRAM_BOT_TOKEN is empty')
    } finally {
      log.mockRestore()
    }
  })

  it('consumes pairing codes once and records callback stances', async () => {
    store = new CallStore(':memory:')
    store.saveCall(call)
    store.createPairCode({ code: '123456', deviceToken: 'device-123', expiresAt: NOW + 600_000 })
    const sender = new FakeSender()
    const service = new TelegramBotService({
      store,
      sender,
      now: () => NOW,
      queue: immediateQueue(),
    })

    await service.pair('chat-1', 'Friends', '/pair 123456')
    await service.pair('chat-2', 'Other', '/pair 123456')
    expect(store.getTelegramChat('chat-1')).toMatchObject({
      deviceToken: 'device-123',
      active: true,
    })
    expect(store.getTelegramChat('chat-2')).toBeUndefined()

    await service.handleCallback({
      callbackQueryId: 'callback-1',
      data: buildCallbackData('called', call.callId),
      chatId: 'chat-1',
      userId: '42',
      displayName: '@sam',
    })
    expect(store.listTelegramStances(call.callId, 'chat-1')).toEqual([
      expect.objectContaining({ userId: '42', stance: 'called' }),
    ])
    expect(sender.answers).toEqual([{ id: 'callback-1', text: 'Recorded: Called it' }])
  })

  it('answers every callback query, including malformed callbacks', async () => {
    store = new CallStore(':memory:')
    const sender = new FakeSender()
    const service = new TelegramBotService({ store, sender, queue: immediateQueue() })
    await service.handleCallback({
      callbackQueryId: 'bad-callback',
      data: 'not-valid',
      userId: '42',
      displayName: '@sam',
    })
    expect(sender.answers).toEqual([
      { id: 'bad-callback', text: 'This button is no longer valid.' },
    ])
  })

  it('posts through the fake sender and edits in place for a paper position', async () => {
    store = new CallStore(':memory:')
    store.saveCall(call)
    store.createPairCode({ code: '123456', deviceToken: 'device-123', expiresAt: NOW + 600_000 })
    store.consumePairCode('123456', { chatId: 'chat-1', label: 'Friends' }, NOW)
    const sender = new FakeSender()
    const service = new TelegramBotService({ store, sender, queue: immediateQueue() })

    await service.postCall(call)
    store.recordAction({
      callId: call.callId,
      idempotencyKey: 'paper-action-1',
      action: 'paper_yes',
      status: 'ok',
      detail: 'paper YES $20 @ 41.0',
      createdAt: NOW,
    })
    await service.updateCall(call.callId)

    expect(sender.sent).toHaveLength(1)
    expect(sender.edited).toHaveLength(1)
    expect(sender.edited[0]?.text).toContain('Position: paper YES $20 @ 41.0')
  })
})

describe('isNotModified', () => {
  it('recognises Telegram\'s unchanged-edit error only', async () => {
    const { isNotModified } = await import('./bot.js')
    expect(isNotModified({ description: 'Bad Request: message is not modified: same content' })).toBe(true)
    expect(isNotModified({ description: 'Bad Request: chat not found' })).toBe(false)
    expect(isNotModified(new Error('x'))).toBe(false)
  })
})
