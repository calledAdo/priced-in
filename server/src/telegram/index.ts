import type { CallCard, ServerMsg, VerdictSnapshot } from '@pricedin/shared'
import { RescoreScheduler, type RescoreClock } from '../calls/rescore.js'
import type { CallStore } from '../calls/store.js'
import type { Config } from '../config.js'
import { selectAiClient } from '../ai/index.js'
import type { CallActionRequest } from '../session/session.js'
import { createTelegramBot } from './bot.js'
import { ShareService } from './share.js'

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface TelegramIntegration {
  onCall(call: CallCard): void
  onReceipt(receipt: CallReceipt): void
  onCallFinal(callId: string, snapshot: VerdictSnapshot): void
  onSourceUpgrade(callId: string): void
  share(request: CallActionRequest, deviceToken?: string): Promise<CallReceipt>
  start(): void
  stop(): Promise<void>
}

export function createTelegramIntegration(options: {
  store: CallStore
  config: Pick<
    Config,
    | 'TELEGRAM_BOT_TOKEN'
    | 'ANTHROPIC_API_KEY'
    | 'CLAUDE_MODEL'
    | 'AI_BASE_URL'
    | 'AI_API_KEY'
    | 'AI_MODEL'
    | 'AI_TIMEOUT_MS'
    | 'DEMO'
  >
  deviceToken?: () => string
  now?: () => number
}): TelegramIntegration {
  const now = options.now ?? Date.now
  const reportError = (error: Error): void => console.error(error.message)
  const aiClient = selectAiClient(options.config)
  const bot = createTelegramBot({
    token: options.config.TELEGRAM_BOT_TOKEN,
    store: options.store,
    now,
    reportError,
  })
  const deviceToken = options.deviceToken ?? (() =>
    options.store.listActiveTelegramChats()[0]?.deviceToken ?? 'unpaired-device')
  const sharing = new ShareService({
    store: options.store,
    aiClient,
    aiTimeoutMs: options.config.AI_TIMEOUT_MS ?? 2_500,
    deviceToken,
    enabled: bot.enabled,
    now,
    reportError,
    publisher: {
      publish: (chatId, text) => bot.service.sendSharedCall(chatId, text),
    },
  })
  const clock: RescoreClock = {
    now,
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle),
  }
  const rescoring = new RescoreScheduler({
    store: options.store,
    clock,
    reportError,
    onResolutionChange: async (callId, resolution) => {
      const call = options.store.getCall(callId)
      if (!call) return
      options.store.saveCall({ ...call, market: { ...call.market, resolution } })
      if (!bot.enabled) return
      await bot.service.updateCall(callId)
    },
    onResult: bot.enabled
      ? async (call) => bot.service.updateCall(call.callId)
      : undefined,
  })

  const run = (operation: Promise<void>): void => {
    void operation.catch((error: unknown) => reportError(toError(error)))
  }

  return {
    onCall(call): void {
      options.store.saveCall(call)
      rescoring.schedule(call)
      if (bot.enabled) run(bot.service.postCall(call))
    },
    onReceipt(receipt): void {
      if (receipt.status === 'rejected') return
      if (bot.enabled) run(bot.service.updateCall(receipt.callId))
    },
    onCallFinal(callId, snapshot): void {
      options.store.updateCallSnapshot(callId, snapshot)
      if (bot.enabled) run(bot.service.updateCall(callId))
    },
    onSourceUpgrade(callId): void {
      if (!bot.enabled) return
      run(bot.service.updateCall(callId))
    },
    share(request, deviceToken): Promise<CallReceipt> {
      return sharing.share(request, deviceToken)
    },
    start(): void {
      rescoring.start()
      bot.start()
    },
    async stop(): Promise<void> {
      rescoring.stop()
      await bot.stop()
    },
  }
}

function toError(value: unknown, message = 'Telegram integration failed'): Error {
  const kind = value instanceof Error ? value.name : typeof value
  // Telegram's own error text (e.g. "Bad Request: message is not modified") carries no chat text or
  // user ids, and without it these failures cannot be diagnosed.
  const description =
    typeof value === 'object' && value !== null && typeof (value as { description?: unknown }).description === 'string'
      ? `: ${(value as { description: string }).description.slice(0, 160)}`
      : ''
  return new Error(`${message} (${kind}${description})`)
}
