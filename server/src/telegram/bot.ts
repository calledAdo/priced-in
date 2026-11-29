import type { CallCard, ServerMsg, VerdictSnapshot } from '@pricedin/shared'
import { Bot, type Context } from 'grammy'
import type { BotFullInfo, Update } from 'grammy/types'
import type {
  CallStore,
  LeaderboardEntry,
  RescoreJobKind,
  ScoreRecord,
  TelegramChat,
  TelegramStance,
} from '../calls/store.js'

const MESSAGE_INTERVAL_MS = 1_000
const MAX_QUOTE_LENGTH = 140
export const GROUP_CHECKS_RETIRED_NOTICE =
  'Group checks were retired; Priced In? now runs on your glasses.'

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface TelegramReplyMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>
}

export interface TelegramSendOptions {
  parse_mode: 'HTML'
  reply_markup?: TelegramReplyMarkup
  reply_parameters?: { message_id: number }
}

export interface TelegramSender {
  sendMessage(
    chatId: string,
    text: string,
    options: TelegramSendOptions,
  ): Promise<{ message_id: number }>
  editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    options: TelegramSendOptions,
  ): Promise<unknown>
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<unknown>
}

export interface QueueClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>
}

const systemQueueClock: QueueClock = {
  now: Date.now,
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
}

export class PerChatQueue {
  readonly #tails = new Map<string, Promise<void>>()
  readonly #nextAt = new Map<string, number>()

  constructor(private readonly clock: QueueClock = systemQueueClock) {}

  enqueue<T>(chatId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(chatId) ?? Promise.resolve()
    const scheduledAt = Math.max(this.clock.now(), this.#nextAt.get(chatId) ?? 0)
    this.#nextAt.set(chatId, scheduledAt + MESSAGE_INTERVAL_MS)
    const result = previous.then(async () => {
      const waitMs = Math.max(0, scheduledAt - this.clock.now())
      if (waitMs > 0) await this.#delay(waitMs)
      return operation()
    })
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.#tails.set(chatId, tail)
    void tail.finally(() => {
      if (this.#tails.get(chatId) === tail) {
        this.#tails.delete(chatId)
        this.#nextAt.delete(chatId)
      }
    })
    return result
  }

  #delay(delayMs: number): Promise<void> {
    return new Promise((resolve) => this.clock.setTimeout(resolve, delayMs))
  }
}

export interface TelegramBotServiceOptions {
  store: CallStore
  sender: TelegramSender
  now?: () => number
  queue?: PerChatQueue
}

export class TelegramBotService {
  readonly #now: () => number
  readonly #queue: PerChatQueue

  constructor(private readonly options: TelegramBotServiceOptions) {
    this.#now = options.now ?? Date.now
    this.#queue = options.queue ?? new PerChatQueue()
  }

  async sendStart(chatId: string): Promise<void> {
    await this.#send(
      chatId,
      [
        '<b>Priced In?</b> logs market calls from your G2 glasses.',
        'Each card freezes the YES price when the words were heard.',
        'Use the buttons to record whether you called it or skipped.',
        'Use /calls for history and /board for your rescored calls.',
        '<i>Information, not advice. Paper trading only.</i>',
      ].join('\n'),
    )
  }

  async pair(chatId: string, chatLabel: string, commandText: string): Promise<void> {
    const code = commandArgument(commandText)
    if (!/^\d{6}$/.test(code)) {
      await this.#send(chatId, 'Send <code>/pair 123456</code> using the code on your glasses.')
      return
    }
    const paired = this.options.store.consumePairCode(code, { chatId, label: chatLabel }, this.#now())
    await this.#send(
      chatId,
      paired
        ? 'Paired. New calls will appear in this chat.'
        : 'That pairing code is invalid, expired, or already used.',
    )
  }

  async calls(chatId: string): Promise<void> {
    if (!(await this.#requireActiveChat(chatId))) return
    const calls = this.options.store.listRecentCalls(10)
    if (calls.length === 0) {
      await this.#send(chatId, 'No calls yet.')
      return
    }
    const lines = calls.map((call) => {
      const result = this.options.store.latestRescoreResult(call.callId)
      const status = result
        ? `${horizonLabel(result.kind)} ${signed(result.movePts)} pts`
        : call.snapshot.final
          ? call.snapshot.verdict
          : 'LIVE'
      return `${formatTime(call.saidAt)} · ${escapeHtml(truncate(call.market.question, 72))}\n${escapeHtml(status)}`
    })
    await this.#send(chatId, `<b>Last ${calls.length} calls</b>\n\n${lines.join('\n\n')}`)
  }

  async board(chatId: string): Promise<void> {
    if (!(await this.#requireActiveChat(chatId))) return
    const entries = this.options.store.listLeaderboard(chatId)
    await this.#send(chatId, renderLeaderboard(entries))
  }

  async mute(chatId: string, commandText: string): Promise<void> {
    if (!(await this.#requireActiveChat(chatId))) return
    const words = commandArgument(commandText).trim().toLocaleLowerCase('en-US')
    if (!words) {
      await this.#send(chatId, 'Usage: <code>/mute &lt;market words&gt;</code>')
      return
    }
    this.options.store.setTelegramMutedWords(chatId, words === 'off' ? '' : words)
    await this.#send(
      chatId,
      words === 'off'
        ? 'Market mute cleared.'
        : `Muted markets matching <i>${escapeHtml(truncate(words, 80))}</i>.`,
    )
  }

  async stop(chatId: string): Promise<void> {
    this.options.store.deactivateTelegramChat(chatId)
    await this.#send(chatId, 'Stopped. Use a new /pair code to reconnect this chat.')
  }

  async groupChecksRetired(chatId: string): Promise<void> {
    await this.#send(chatId, GROUP_CHECKS_RETIRED_NOTICE)
  }

  async postCall(call: CallCard): Promise<void> {
    const chats = this.options.store
      .listActiveTelegramChats()
      .filter((chat) => !isMuted(chat, call))
    await Promise.all(
      chats.map(async (chat) => {
        const message = await this.#send(chat.chatId, renderCallCard(call), callButtons(call.callId))
        this.options.store.saveTelegramMessage({
          callId: call.callId,
          chatId: chat.chatId,
          messageId: message.message_id,
        })
      }),
    )
  }

  async sendSharedCall(chatId: string, text: string): Promise<void> {
    await this.#send(chatId, text)
  }

  async updateCall(callId: string): Promise<void> {
    const call = this.options.store.getCall(callId)
    if (!call) return
    await Promise.all(
      this.options.store.listTelegramMessages(callId).map(async (message) => {
        const chat = this.options.store.getTelegramChat(message.chatId)
        const score = chat
          ? this.options.store.getScore(callId, chat.chatId, `wearer:${chat.deviceToken}`)
          : undefined
        await this.#edit(
          message.chatId,
          message.messageId,
          renderCallCard(call, this.options.store.latestSuccessfulPaperDetail(callId), score),
          callButtons(callId),
        )
      }),
    )
  }

  async handleCallback(input: {
    callbackQueryId: string
    data: string
    chatId?: string
    userId: string
    displayName: string
  }): Promise<void> {
    let answer = 'Could not record that stance.'
    try {
      const parsed = parseCallbackData(input.data)
      if (!parsed || !input.chatId) {
        answer = 'This button is no longer valid.'
        return
      }
      const chat = this.options.store.getTelegramChat(input.chatId)
      if (!chat?.active) {
        answer = 'Pair this chat first.'
        return
      }
      if (!this.options.store.getCall(parsed.callId)) {
        answer = 'That call is no longer available.'
        return
      }
      this.options.store.saveTelegramStance(
        {
          callId: parsed.callId,
          chatId: input.chatId,
          userId: input.userId,
          displayName: input.displayName,
          stance: parsed.stance,
        },
        this.#now(),
      )
      answer = parsed.stance === 'called' ? 'Recorded: Called it' : 'Recorded: Skip'
    } finally {
      await this.options.sender.answerCallbackQuery(input.callbackQueryId, answer)
    }
  }

  async #requireActiveChat(chatId: string): Promise<boolean> {
    if (this.options.store.getTelegramChat(chatId)?.active) return true
    await this.#send(chatId, 'Pair this chat first with <code>/pair 123456</code>.')
    return false
  }

  #send(
    chatId: string,
    text: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<{ message_id: number }> {
    return this.#queue.enqueue(chatId, () =>
      this.options.sender.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    )
  }

  #edit(
    chatId: string,
    messageId: number,
    text: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<unknown> {
    return this.#queue.enqueue(chatId, () =>
      this.options.sender.editMessageText(chatId, messageId, text, {
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    )
  }
}

export interface TelegramBotController {
  enabled: boolean
  service: TelegramBotService
  handleUpdate(update: Update): Promise<void>
  waitForIdle(): Promise<void>
  start(): void
  stop(): Promise<void>
}

export function createTelegramBot(options: {
  token: string
  store: CallStore
  now?: () => number
  sender?: TelegramSender
  queue?: PerChatQueue
  botInfo?: BotFullInfo
  reportError?: (error: Error) => void
}): TelegramBotController {
  const reportError = options.reportError ?? ((error: Error) => console.error(error.message))
  if (!options.token) {
    const disabledSender: TelegramSender = options.sender ?? {
      sendMessage: async () => ({ message_id: 0 }),
      editMessageText: async () => undefined,
      answerCallbackQuery: async () => undefined,
    }
    return {
      enabled: false,
      service: new TelegramBotService({
        store: options.store,
        sender: disabledSender,
        now: options.now,
        queue: options.queue,
      }),
      handleUpdate: async () => undefined,
      waitForIdle: async () => undefined,
      start: () => console.log('Telegram bot disabled: TELEGRAM_BOT_TOKEN is empty'),
      stop: async () => undefined,
    }
  }

  const bot = new Bot(options.token, options.botInfo ? { botInfo: options.botInfo } : undefined)
  const sender = options.sender ?? senderFromContextBot(bot)
  const service = new TelegramBotService({
    store: options.store,
    sender,
    now: options.now,
    queue: options.queue,
  })

  bot.command('start', (context) => service.sendStart(String(context.chat.id)))
  bot.command('pair', (context) =>
    service.pair(String(context.chat.id), chatLabel(context), context.message?.text ?? '/pair'),
  )
  bot.command('calls', (context) => service.calls(String(context.chat.id)))
  bot.command('board', (context) => service.board(String(context.chat.id)))
  bot.command('mute', (context) =>
    service.mute(String(context.chat.id), context.message?.text ?? '/mute'),
  )
  bot.command('stop', (context) => service.stop(String(context.chat.id)))
  for (const command of ['check', 'watch', 'unwatch', 'sources', 'forget']) {
    bot.command(command, (context) => service.groupChecksRetired(String(context.chat.id)))
  }
  bot.on('callback_query:data', (context) =>
    service.handleCallback({
      callbackQueryId: context.callbackQuery.id,
      data: context.callbackQuery.data,
      chatId: context.callbackQuery.message ? String(context.callbackQuery.message.chat.id) : undefined,
      userId: String(context.from.id),
      displayName: userDisplayName(context),
    }),
  )
  bot.catch((error) => reportError(toError(error.error, 'Telegram bot update failed')))

  let polling: Promise<void> | undefined
  return {
    enabled: true,
    service,
    handleUpdate(update): Promise<void> {
      return bot.handleUpdate(update)
    },
    waitForIdle: async () => undefined,
    start(): void {
      if (polling) return
      polling = bot.start().catch((error: unknown) => {
        polling = undefined
        reportError(toError(error, 'Telegram long polling failed'))
      })
    },
    async stop(): Promise<void> {
      if (!polling) return
      await bot.stop()
      await polling
      polling = undefined
    },
  }
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function buildCallbackData(stance: TelegramStance, callId: string): string {
  const data = `stance:${stance}:${callId}`
  if (Buffer.byteLength(data, 'utf8') > 64) throw new Error('Telegram callback data exceeds 64 bytes')
  return data
}

export function parseCallbackData(
  data: string,
): { stance: TelegramStance; callId: string } | undefined {
  const match = /^stance:(called|skip):([A-Za-z0-9-]{1,44})$/.exec(data)
  if (!match || Buffer.byteLength(data, 'utf8') > 64) return undefined
  return { stance: match[1] as TelegramStance, callId: match[2]! }
}

export function renderCallCard(
  call: CallCard,
  positionDetail?: string,
  score?: ScoreRecord,
): string {
  const snapshot = call.snapshot
  const status = snapshot.final ? `Verdict: ${snapshot.verdict}` : `LIVE · ${snapshot.verdict}`
  const lines = [
    `<i>“${escapeHtml(truncate(call.quote, MAX_QUOTE_LENGTH))}”</i>`,
    `<b>${escapeHtml(truncate(call.market.question, 180))}</b>`,
    `YES at quote: ${snapshot.priceAtQuote.toFixed(1)}%`,
    `${status} · ${signed(snapshot.movePts)} pts`,
  ]
  if (positionDetail) lines.push(`Position: ${escapeHtml(positionDetail)}`)
  if (score) lines.push(renderResultLine(score))
  return lines.join('\n')
}

export function renderLeaderboard(entries: readonly LeaderboardEntry[]): string {
  if (entries.length === 0) return '<b>Leaderboard</b>\nNo scored calls yet.'
  const header = 'NAME          PTS CALLS HIT'
  const rows = entries.map((entry) => {
    const name = truncate(entry.displayName, 12).padEnd(12)
    const points = signed(entry.points).padStart(4)
    const calls = String(entry.calls).padStart(5)
    const hitRate = `${Math.round((entry.hits / entry.calls) * 100)}%`.padStart(4)
    return `${name} ${points} ${calls} ${hitRate}`
  })
  return `<b>Leaderboard</b>\n<pre>${escapeHtml([header, ...rows].join('\n'))}</pre>`
}

function renderResultLine(score: ScoreRecord): string {
  const labels: Record<ScoreRecord['status'], string> = {
    calledIt: '✓ Called it',
    disciplined: '✓ Disciplined',
    wrong: '✗ Wrong',
    missed: 'Missed',
  }
  return `${labels[score.status]}: ${signed(score.movePts)} pts in ${horizonLabel(score.horizon)}`
}

function horizonLabel(horizon: RescoreJobKind): string {
  if (horizon === 'resolution') return 'resolution'
  if (horizon === 'one_hour') return '1 h'
  return '5 min'
}

function callButtons(callId: string): TelegramReplyMarkup {
  return {
    inline_keyboard: [
      [
        { text: 'Called it ✋', callback_data: buildCallbackData('called', callId) },
        { text: 'Skip', callback_data: buildCallbackData('skip', callId) },
      ],
    ],
  }
}

function commandArgument(text: string): string {
  return text.trim().replace(/^\S+\s*/, '')
}

function isMuted(chat: TelegramChat, call: CallCard): boolean {
  const needle = chat.mutedWords.trim().toLocaleLowerCase('en-US')
  if (!needle) return false
  const haystack = `${call.market.question} ${call.event}`.toLocaleLowerCase('en-US')
  return haystack.includes(needle)
}

function formatTime(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(11, 16)
}

function truncate(value: string, maxLength: number): string {
  const characters = Array.from(value)
  return characters.length <= maxLength ? value : `${characters.slice(0, maxLength - 1).join('')}…`
}

function signed(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(Number.isInteger(rounded) ? 0 : 1)}`
}

function chatLabel(context: Context): string {
  if (context.chat?.type === 'private') return userDisplayName(context)
  return 'title' in (context.chat ?? {}) && typeof context.chat?.title === 'string'
    ? context.chat.title
    : `Chat ${context.chat?.id ?? ''}`
}

function userDisplayName(context: Context): string {
  const user = context.from
  if (!user) return 'Telegram user'
  if (user.username) return `@${user.username}`
  return [user.first_name, user.last_name].filter(Boolean).join(' ')
}

function senderFromContextBot(bot: Bot): TelegramSender {
  return {
    sendMessage: (chatId, text, options) => bot.api.sendMessage(chatId, text, options),
    editMessageText: async (chatId, messageId, text, options) => {
      try {
        await bot.api.editMessageText(chatId, messageId, text, options)
      } catch (error) {
        // Re-rendering an unchanged card is a no-op, not a failure (seen live on follow-up edits).
        if (isNotModified(error)) return
        throw error
      }
    },
    answerCallbackQuery: (callbackQueryId, text) =>
      bot.api.answerCallbackQuery(callbackQueryId, text ? { text } : {}),
  }
}

function toError(value: unknown, message: string): Error {
  const kind = value instanceof Error ? value.name : typeof value
  return new Error(`${message} (${kind})`)
}

export function applyFinalSnapshot(
  store: CallStore,
  callId: string,
  snapshot: VerdictSnapshot,
): void {
  store.updateCallSnapshot(callId, snapshot)
}

export function isNotModified(error: unknown): boolean {
  const description =
    typeof error === 'object' && error !== null ? (error as { description?: unknown }).description : undefined
  return typeof description === 'string' && description.includes('message is not modified')
}
