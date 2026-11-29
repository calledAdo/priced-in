import type { CallCard } from '@pricedin/shared'
import type { Update } from 'grammy/types'
import { afterEach, describe, expect, it } from 'vitest'
import { ShareService } from './share.js'
import { TelegramHandlerHarness } from './__harness__.js'
import { GROUP_CHECKS_RETIRED_NOTICE } from './bot.js'

const NOW = Date.parse('2026-11-28T12:00:00Z')

const call: CallCard = {
  callId: 'glasses-call-1',
  sessionId: 'glasses-session',
  saidAt: NOW,
  quote: 'The central bank cut its policy rate by fifty basis points today.',
  event: 'Policy rate cut',
  expectedDirection: 'up',
  market: {
    marketId: 'rate-cut',
    question: 'Will the central bank cut rates this month?',
    yesTokenId: 'yes-rate-cut',
  },
  windowEndsAt: NOW + 60_000,
  snapshot: {
    verdict: 'PRICED_IN',
    priceAtQuote: 40,
    priceNow: 44,
    movePts: 4,
    noisePts: 1,
    z: 4,
    spreadPts: 1,
    final: true,
  },
}

function telegramMessage(
  updateId: number,
  chatType: 'private' | 'group',
  text: string,
): Update {
  const commandLength = text.split(' ', 1)[0]?.length ?? 0
  const chat = chatType === 'private'
    ? { id: 42, type: 'private' as const, first_name: 'Alice' }
    : { id: -42, type: 'group' as const, title: 'Friends' }
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(NOW / 1_000),
      chat,
      from: { id: 42, is_bot: false, first_name: 'Alice' },
      text,
      ...(text.startsWith('/')
        ? { entities: [{ type: 'bot_command' as const, offset: 0, length: commandLength }] }
        : {}),
    },
  }
}

describe('real Grammy Telegram handlers', () => {
  let harness: TelegramHandlerHarness | undefined

  afterEach(() => {
    harness?.close()
    harness = undefined
  })

  it('keeps /start and /pair working in direct chats and groups', async () => {
    harness = new TelegramHandlerHarness({ now: () => NOW })
    await harness.handle(telegramMessage(1, 'private', '/start'))
    expect(harness.api.sent.at(-1)?.text).toContain('G2 glasses')

    for (const [index, chatType] of (['private', 'group'] as const).entries()) {
      harness.store.createPairCode({
        code: `12345${index}`,
        deviceToken: `device-${chatType}`,
        expiresAt: NOW + 60_000,
      })
      const command = chatType === 'group'
        ? `/pair@priced_in_test_bot 12345${index}`
        : `/pair 12345${index}`
      await harness.handle(telegramMessage(index + 2, chatType, command))
      expect(harness.api.sent.at(-1)?.text).toContain('Paired.')
    }
  })

  it('keeps /calls, /board, /mute, and /stop working for a paired chat', async () => {
    harness = new TelegramHandlerHarness({ now: () => NOW })
    harness.store.createPairCode({ code: '654321', deviceToken: 'device-1', expiresAt: NOW + 60_000 })
    await harness.handle(telegramMessage(10, 'private', '/pair 654321'))
    harness.store.saveCall(call)
    harness.store.saveScore({
      callId: call.callId,
      chatId: '42',
      actorId: 'wearer:device-1',
      displayName: 'Alice',
      status: 'calledIt',
      points: 3,
      movePts: 4,
      horizon: 'one_hour',
      createdAt: NOW,
    })

    await harness.handle(telegramMessage(11, 'private', '/calls'))
    expect(harness.api.sent.at(-1)?.text).toContain('Last 1 calls')
    await harness.handle(telegramMessage(12, 'private', '/board'))
    expect(harness.api.sent.at(-1)?.text).toContain('Alice')
    await harness.handle(telegramMessage(13, 'private', '/mute rates'))
    expect(harness.store.getTelegramChat('42')?.mutedWords).toBe('rates')
    await harness.handle(telegramMessage(14, 'private', '/stop'))
    expect(harness.store.getTelegramChat('42')?.active).toBe(false)
  })

  it.each(['private', 'group'] as const)(
    'answers a stray /check once in a %s chat with the retirement notice',
    async (chatType) => {
      harness = new TelegramHandlerHarness()
      await harness.handle(telegramMessage(20, chatType, '/check this claim'))
      expect(harness.api.sent.map(({ text }) => text)).toEqual([GROUP_CHECKS_RETIRED_NOTICE])
    },
  )

  it.each(['watch', 'unwatch', 'sources', 'forget'])(
    'answers retired /%s with the same one-line notice',
    async (command) => {
      harness = new TelegramHandlerHarness()
      await harness.handle(telegramMessage(30, 'group', `/${command}`))
      expect(harness.api.sent.map(({ text }) => text)).toEqual([GROUP_CHECKS_RETIRED_NOTICE])
    },
  )

  it('does not inspect passive group text', async () => {
    harness = new TelegramHandlerHarness()
    await harness.handle(telegramMessage(40, 'group', 'The central bank cut rates.'))
    expect(harness.api.sent).toHaveLength(0)
  })

  it('keeps the paired share happy path working through the bot publisher', async () => {
    harness = new TelegramHandlerHarness({ now: () => NOW })
    harness.store.createPairCode({ code: '111111', deviceToken: 'share-device', expiresAt: NOW + 60_000 })
    await harness.handle(telegramMessage(50, 'group', '/pair 111111'))
    harness.store.saveCall(call)
    const sharing = new ShareService({
      store: harness.store,
      publisher: { publish: (chatId, text) => harness!.controller.service.sendSharedCall(chatId, text) },
      aiTimeoutMs: 100,
      deviceToken: () => 'share-device',
      now: () => NOW,
    })

    const receipt = await sharing.share({
      callId: call.callId,
      action: 'share',
      idempotencyKey: 'handler-share-key',
    })

    expect(receipt.status).toBe('ok')
    expect(harness.api.sent.at(-1)?.text).toContain('info, not advice')
  })
})
