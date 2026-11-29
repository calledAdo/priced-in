import { EventEmitter } from 'node:events'
import WebSocket, { type ClientOptions, type RawData } from 'ws'
import type { SegmentListener, SttProvider, TranscriptSegment } from './types.js'

const DEEPGRAM_STREAM_URL =
  'wss://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&smart_format=true&punctuate=true&endpointing=300'
const BYTES_PER_SECOND = 16_000 * 2
const KEEPALIVE_INTERVAL_MS = 5_000
const RECONNECT_DELAY_MS = 1_000

export type DeepgramSocketFactory = (url: string, options: ClientOptions) => WebSocket

export interface DeepgramSttOptions {
  socketFactory?: DeepgramSocketFactory
  now?: () => number
  report?: (message: string, error?: unknown) => void
}

export class DeepgramStt extends EventEmitter implements SttProvider {
  readonly #socketFactory: DeepgramSocketFactory
  readonly #now: () => number
  readonly #report: (message: string, error?: unknown) => void
  #socket: WebSocket | undefined
  #sessionAudioStartMs = 0
  #bytesReceived = 0
  #lastAudioAt = 0
  #keepAliveTimer: NodeJS.Timeout | undefined
  #reconnectTimer: NodeJS.Timeout | undefined
  #running = false
  #reportedDrop = false

  constructor(
    private readonly apiKey: string,
    options: DeepgramSttOptions = {},
  ) {
    super()
    if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for live transcription')
    this.#socketFactory = options.socketFactory ?? ((url, socketOptions) => new WebSocket(url, socketOptions))
    this.#now = options.now ?? Date.now
    this.#report = options.report ?? ((message, error) => console.error(message, error ?? ''))
  }

  override on(event: 'segment', listener: SegmentListener): this {
    return super.on(event, listener)
  }

  async start(): Promise<void> {
    if (this.#running) return
    this.#running = true
    this.#bytesReceived = 0
    this.#reportedDrop = false
    this.#sessionAudioStartMs = this.#now()
    this.#lastAudioAt = this.#sessionAudioStartMs
    await this.#connect(true)
    this.#keepAliveTimer = setInterval(() => this.#sendKeepAlive(), KEEPALIVE_INTERVAL_MS)
  }

  pushAudio(pcm: Buffer): void {
    if (!this.#running || pcm.length === 0) return
    this.#bytesReceived += pcm.length
    this.#lastAudioAt = this.#now()
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(pcm)
      this.#reportedDrop = false
      return
    }
    if (!this.#reportedDrop) {
      this.#report('Deepgram disconnected; dropping audio until the stream reconnects')
      this.#reportedDrop = true
    }
  }

  async stop(): Promise<void> {
    this.#running = false
    if (this.#keepAliveTimer) clearInterval(this.#keepAliveTimer)
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer)
    this.#keepAliveTimer = undefined
    this.#reconnectTimer = undefined
    const socket = this.#socket
    this.#socket = undefined
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'CloseStream' }))
      socket.close()
    } else if (socket?.readyState === WebSocket.CONNECTING) {
      socket.close()
    }
  }

  async #connect(initial: boolean): Promise<void> {
    if (!this.#running) return
    let streamAnchorMs =
      this.#sessionAudioStartMs + Math.round((this.#bytesReceived / BYTES_PER_SECOND) * 1_000)
    const socket = this.#socketFactory(DEEPGRAM_STREAM_URL, {
      headers: { Authorization: `Token ${this.apiKey}` },
    })
    this.#socket = socket

    socket.on('open', () => {
      streamAnchorMs =
        this.#sessionAudioStartMs + Math.round((this.#bytesReceived / BYTES_PER_SECOND) * 1_000)
      this.#reportedDrop = false
    })
    socket.on('message', (data) => this.#handleMessage(data, streamAnchorMs))
    socket.on('error', (error) => this.#report('Deepgram WebSocket error', error))
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = undefined
      if (this.#running) this.#scheduleReconnect()
    })

    if (!initial) return
    await new Promise<void>((resolve, reject) => {
      const opened = (): void => {
        cleanup()
        resolve()
      }
      const failed = (error: Error): void => {
        cleanup()
        reject(error)
      }
      const closed = (): void => {
        cleanup()
        reject(new Error('Deepgram connection closed before opening'))
      }
      const cleanup = (): void => {
        socket.off('open', opened)
        socket.off('error', failed)
        socket.off('close', closed)
      }
      socket.once('open', opened)
      socket.once('error', failed)
      socket.once('close', closed)
    })
  }

  #handleMessage(data: RawData, streamAnchorMs: number): void {
    let payload: unknown
    try {
      payload = JSON.parse(rawDataToString(data))
    } catch (error) {
      this.#report('Deepgram returned invalid JSON', error)
      return
    }
    const segment = deepgramMessageToSegment(payload, streamAnchorMs)
    if (segment) this.emit('segment', segment)
  }

  #sendKeepAlive(): void {
    if (
      this.#socket?.readyState === WebSocket.OPEN &&
      this.#now() - this.#lastAudioAt >= KEEPALIVE_INTERVAL_MS
    ) {
      this.#socket.send(JSON.stringify({ type: 'KeepAlive' }))
    }
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer) return
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      void this.#connect(false).catch((error: unknown) => {
        this.#report('Deepgram reconnect failed', error)
        this.#scheduleReconnect()
      })
    }, RECONNECT_DELAY_MS)
  }
}

export function deepgramMessageToSegment(
  payload: unknown,
  streamAnchorMs: number,
): TranscriptSegment | undefined {
  if (!isRecord(payload) || payload.type !== 'Results' || !isRecord(payload.channel)) return undefined
  const alternatives = payload.channel.alternatives
  if (!Array.isArray(alternatives) || !isRecord(alternatives[0])) return undefined
  const transcript = alternatives[0].transcript
  const words = parseWords(alternatives[0].words, streamAnchorMs)
  const start = payload.start
  const duration = payload.duration
  if (
    typeof transcript !== 'string' ||
    transcript.trim().length === 0 ||
    typeof start !== 'number' ||
    typeof duration !== 'number' ||
    !Number.isFinite(start) ||
    !Number.isFinite(duration)
  ) {
    return undefined
  }
  return {
    text: transcript,
    isFinal: payload.is_final === true,
    startMs: streamAnchorMs + Math.round(start * 1_000),
    endMs: streamAnchorMs + Math.round((start + duration) * 1_000),
    ...(words.length > 0 ? { words } : {}),
  }
}

function parseWords(value: unknown, streamAnchorMs: number): NonNullable<TranscriptSegment['words']> {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item)) return []
    const { word, start, end, confidence } = item
    if (
      typeof word !== 'string' ||
      word.length === 0 ||
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      typeof confidence !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      confidence > 1
    ) return []
    return [{
      text: word,
      start: streamAnchorMs + Math.round(start * 1_000),
      end: streamAnchorMs + Math.round(end * 1_000),
      confidence,
    }]
  })
}

function rawDataToString(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
