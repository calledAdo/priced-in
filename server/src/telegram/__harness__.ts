import type { BotFullInfo, Update } from 'grammy/types'
import { CallStore } from '../calls/store.js'
import {
  createTelegramBot,
  PerChatQueue,
  type TelegramBotController,
  type TelegramSendOptions,
  type TelegramSender,
} from './bot.js'

const BOT_INFO: BotFullInfo = {
  id: 999,
  is_bot: true,
  first_name: 'Priced In',
  username: 'priced_in_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
}

export interface RecordedSend {
  chatId: string
  text: string
  options: TelegramSendOptions
  messageId: number
}

export interface RecordedEdit {
  chatId: string
  messageId: number
  text: string
  options: TelegramSendOptions
}

export class RecordingTelegramApi implements TelegramSender {
  readonly sent: RecordedSend[] = []
  readonly edited: RecordedEdit[] = []
  readonly callbackAnswers: Array<{ callbackQueryId: string; text?: string }> = []
  #nextMessageId = 10_000

  async sendMessage(
    chatId: string,
    text: string,
    options: TelegramSendOptions,
  ): Promise<{ message_id: number }> {
    const messageId = this.#nextMessageId++
    this.sent.push({ chatId, text, options, messageId })
    return { message_id: messageId }
  }

  async editMessageText(
    chatId: string,
    messageId: number,
    text: string,
    options: TelegramSendOptions,
  ): Promise<void> {
    this.edited.push({ chatId, messageId, text, options })
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    this.callbackAnswers.push({ callbackQueryId, ...(text === undefined ? {} : { text }) })
  }
}

export interface TelegramHarnessOptions {
  now?: () => number
}

export class TelegramHandlerHarness {
  readonly store = new CallStore(':memory:')
  readonly api = new RecordingTelegramApi()
  readonly errors: Error[] = []
  readonly controller: TelegramBotController

  constructor(options: TelegramHarnessOptions = {}) {
    let queueNow = 0
    const queue = new PerChatQueue({
      now: () => (queueNow += 1_000),
      setTimeout: (callback) => {
        callback()
        return 0 as unknown as ReturnType<typeof setTimeout>
      },
    })
    this.controller = createTelegramBot({
      token: '999:test-token',
      store: this.store,
      sender: this.api,
      queue,
      botInfo: BOT_INFO,
      now: options.now,
      reportError: (error) => this.errors.push(error),
    })
  }

  async handle(update: Update): Promise<void> {
    await this.controller.handleUpdate(update)
  }

  async waitForIdle(): Promise<void> {
    await this.controller.waitForIdle()
  }

  close(): void {
    this.store.close()
  }
}
