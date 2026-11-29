import { sourceBadge, type CallCard, type ServerMsg } from '@pricedin/shared'
import { z } from 'zod'
import type { AiClient } from '../ai/index.js'
import type { CallStore } from '../calls/store.js'
import type { CallActionRequest } from '../session/session.js'
import { escapeHtml } from './bot.js'
import { renderResolution, renderSource } from './render.js'

const SHARES_PER_HOUR = 10
const SHARE_WINDOW_MS = 60 * 60_000
const MAX_DRAFT_LENGTH = 140
const draftSchema = z.object({ line: z.string() })

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface SharePublisher {
  publish(chatId: string, text: string): Promise<void>
}

export interface ShareServiceOptions {
  store: CallStore
  publisher: SharePublisher
  aiClient?: AiClient
  aiTimeoutMs: number
  deviceToken: () => string
  enabled?: boolean
  now?: () => number
  reportError?: (error: Error) => void
}

export class ShareService {
  readonly #now: () => number
  readonly #reportError: (error: Error) => void
  readonly #shareTails = new Map<string, Promise<void>>()

  constructor(private readonly options: ShareServiceOptions) {
    this.#now = options.now ?? Date.now
    this.#reportError = options.reportError ?? ((error) => console.error(error.message))
  }

  async share(request: CallActionRequest, deviceToken?: string): Promise<CallReceipt> {
    const previous = this.#shareTails.get(request.callId) ?? Promise.resolve()
    const result = previous.then(() => this.#share(request, deviceToken ?? this.options.deviceToken()))
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.#shareTails.set(request.callId, tail)
    void tail.finally(() => {
      if (this.#shareTails.get(request.callId) === tail) this.#shareTails.delete(request.callId)
    })
    return result
  }

  async #share(request: CallActionRequest, deviceToken: string): Promise<CallReceipt> {
    const duplicate = this.options.store.getAction(request.idempotencyKey)
    if (duplicate) return receipt(request, 'duplicate', duplicate.detail)
    const call = this.options.store.getCall(request.callId)
    if (!call) return receipt(request, 'rejected', 'Unknown call')

    const chat = this.options.store.getActiveTelegramChatForDevice(deviceToken)
    if (!chat || this.options.enabled === false) {
      return this.#reject(request, deviceToken, 'pair Telegram first')
    }
    if (this.options.store.hasSuccessfulShare(call.callId)) {
      return this.#reject(request, deviceToken, 'call already shared')
    }
    if (
      this.options.store.countSuccessfulSharesSince(deviceToken, this.#now() - SHARE_WINDOW_MS) >=
      SHARES_PER_HOUR
    ) {
      return this.#reject(request, deviceToken, 'share rate limit reached')
    }

    const draft = await draftShareLine(
      call,
      this.options.aiClient,
      this.options.aiTimeoutMs,
      this.#reportError,
    )
    try {
      await this.options.publisher.publish(chat.chatId, renderSharedCall(call, draft))
    } catch (error) {
      this.#reportError(stageError('Telegram share failed at publish', error))
      return this.#reject(request, deviceToken, 'share failed')
    }

    const detail = `shared to ${lensTitle(chat.label, 30)}`
    const result = this.options.store.recordShareAction({
      ...request,
      status: 'ok',
      detail,
      deviceToken,
      createdAt: this.#now(),
    })
    return receipt(request, result.inserted ? 'ok' : 'duplicate', result.action.detail)
  }

  #reject(request: CallActionRequest, deviceToken: string, detail: string): CallReceipt {
    const result = this.options.store.recordShareAction({
      ...request,
      status: 'rejected',
      detail,
      deviceToken,
      createdAt: this.#now(),
    })
    return receipt(request, result.inserted ? 'rejected' : 'duplicate', result.action.detail)
  }
}

export async function draftShareLine(
  call: CallCard,
  aiClient: AiClient | undefined,
  timeoutMs: number,
  reportError: (error: Error) => void = (error) => console.error(error.message),
): Promise<string> {
  if (aiClient) {
    try {
      const result = await aiClient.completeJson({
        system: [
          'Draft one neutral Telegram line of at most 140 characters.',
          'No advice, hype, calls to action, or URLs.',
          'Do not present the claim as more certain than its source tier.',
          'Return JSON with only a line field.',
        ].join(' '),
        user: JSON.stringify({
          quote: call.quote,
          market: call.market.question,
          yesPercent: call.snapshot.priceNow,
          verdict: plainVerdict(call.snapshot.verdict),
          sourceTier: call.claimSource?.tier ?? 'UNCONFIRMED',
          sourceLabel: call.claimSource?.label ?? 'unconfirmed',
        }),
        schema: draftSchema,
        maxTokens: 100,
        timeoutMs,
      })
      const line = result?.line.trim()
      if (line && validDraft(line)) return line
      if (result) reportError(new Error('AI share draft failed validation; using template'))
    } catch (error) {
      reportError(stageError('AI share draft failed at provider', error))
    }
  }
  return fallbackShareLine(call)
}

export function fallbackShareLine(call: CallCard): string {
  return `Heard: "${truncate(call.quote, 80)}" · ${truncate(call.market.question, 60)} YES ${formatPercent(call.snapshot.priceNow)}% · ${plainVerdict(call.snapshot.verdict)} · source: ${sourceBadge(call.claimSource)}`
}

export function renderSharedCall(call: CallCard, draft: string): string {
  const snapshot = call.snapshot
  const lines = [
    escapeHtml(draft),
    `▶ <b>${escapeHtml(plainVerdict(snapshot.verdict).toUpperCase())}</b> · z ${snapshot.z.toFixed(1)}`,
    `→ ${escapeHtml(truncate(call.market.question, 180))} <b>YES ${snapshot.priceNow.toFixed(1)}%</b>`,
    `${signed(snapshot.movePts)} pts since quote · noise ±${snapshot.noisePts.toFixed(1)}`,
    renderSource(call),
  ]
  const resolution = renderResolution(call)
  if (resolution) lines.push(resolution)
  lines.push('info, not advice')
  return lines.join('\n')
}

function validDraft(line: string): boolean {
  return (
    Array.from(line).length <= MAX_DRAFT_LENGTH &&
    !/[\r\n]/.test(line) &&
    !/(?:https?:\/\/|www\.|\b[a-z0-9-]+\.[a-z]{2,}(?:\/\S*)?)/i.test(line)
  )
}

function plainVerdict(verdict: CallCard['snapshot']['verdict']): string {
  return verdict.replaceAll('_', ' ').toLocaleLowerCase('en-US')
}

function truncate(value: string, maxLength: number): string {
  const characters = Array.from(value)
  return characters.length <= maxLength
    ? value
    : `${characters.slice(0, Math.max(0, maxLength - 3)).join('')}...`
}

function lensTitle(value: string, maxLength: number): string {
  const printable = Array.from(value)
    .map((character) => (character === '·' || /^[\x20-\x7E]$/.test(character) ? character : '?'))
    .join('')
    .trim()
  return truncate(printable || 'Telegram', maxLength)
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return rounded.toFixed(Number.isInteger(rounded) ? 0 : 1)
}

function signed(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}`
}

function receipt(
  request: CallActionRequest,
  status: CallReceipt['status'],
  detail: string,
): CallReceipt {
  return {
    type: 'call.receipt',
    callId: request.callId,
    idempotencyKey: request.idempotencyKey,
    status,
    detail,
  }
}

function stageError(stage: string, value: unknown): Error {
  const kind = value instanceof Error ? value.name : typeof value
  return new Error(`${stage} (${kind})`)
}
