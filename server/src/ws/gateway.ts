import { ClientMsg, type ClientMsg as ClientMessage, type Preset, type ServerMsg } from '@pricedin/shared'
import type { RawData, WebSocket, WebSocketServer } from 'ws'
import type { CallActionRequest, SessionStart } from '../session/session.js'
import type { TopicCapture } from '../speech/topic.js'

const HEARTBEAT_INTERVAL_MS = 10_000
const MAX_MISSED_PINGS = 3

type CallReceipt = Extract<ServerMsg, { type: 'call.receipt' }>

export interface DeviceSession {
  start(options: SessionStart): Promise<void>
  stop(): Promise<void>
  pushAudio(pcm: Buffer): void
  muteMarket(marketId: string): void
  act(request: CallActionRequest): Promise<CallReceipt>
}

export interface GatewayDependencies {
  demo: boolean
  presets: readonly Preset[]
  isPaired?: (deviceToken: string) => boolean
  createSession: (
    sink: (message: ServerMsg) => void,
    mode: 'live' | 'replay',
    presetId?: string,
    /** The device token from this connection's hello; undefined before hello. */
    deviceToken?: string,
  ) => DeviceSession | Promise<DeviceSession>
  createTopicCapture?: () => TopicCapture
  reportError?: (error: Error) => void
}

export type ClientFrameResult =
  | { success: true; message: ClientMessage }
  | { success: false; message: string }

export function validateClientFrame(data: RawData): ClientFrameResult {
  let value: unknown
  try {
    value = JSON.parse(rawDataToString(data))
  } catch {
    return { success: false, message: 'Frame must be valid JSON' }
  }
  const parsed = ClientMsg.safeParse(value)
  if (!parsed.success) {
    return { success: false, message: parsed.error.issues.map((issue) => issue.message).join('; ') }
  }
  return { success: true, message: parsed.data }
}

export class WebSocketGateway {
  readonly #reportError: (error: Error) => void

  constructor(private readonly dependencies: GatewayDependencies) {
    this.#reportError = dependencies.reportError ?? ((error) => console.error(error.message))
  }

  attach(server: WebSocketServer): void {
    server.on('connection', (socket) => this.handleConnection(socket))
  }

  handleConnection(socket: WebSocket): void {
    const send = (message: ServerMsg): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
    }
    let session: DeviceSession | undefined
    let deviceToken: string | undefined
    const topicCapture = this.dependencies.createTopicCapture?.()
    let capturingTopic = false
    let requestChain = Promise.resolve()
    let missedPings = 0
    const heartbeat = setInterval(() => {
      missedPings += 1
      if (missedPings >= MAX_MISSED_PINGS) {
        clearInterval(heartbeat)
        socket.terminate()
      }
    }, HEARTBEAT_INTERVAL_MS)

    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        const pcm = rawDataToBuffer(data)
        requestChain = requestChain.then(() => {
          if (capturingTopic) topicCapture?.pushAudio(pcm)
          else session?.pushAudio(pcm)
        })
        return
      }
      const parsed = validateClientFrame(data)
      if (!parsed.success) {
        send({ type: 'error', code: 'INVALID_MESSAGE', message: parsed.message })
        return
      }
      if (parsed.message.type === 'ping') missedPings = 0
      requestChain = requestChain
        .then(() =>
          this.#route(
            parsed.message,
            {
              getSession: () => session,
              getDeviceToken: () => deviceToken,
              setDeviceToken: (value) => {
                deviceToken = value
              },
              replaceSession: (next) => {
                session = next
              },
              topicCapture,
              getCapturingTopic: () => capturingTopic,
              setCapturingTopic: (value) => {
                capturingTopic = value
              },
            },
            send,
          ),
        )
        .catch((error: unknown) => {
          const normalized = toError(error)
          this.#reportError(normalized)
          send({ type: 'error', code: 'REQUEST_FAILED', message: normalized.message })
        })
    })
    socket.on('close', () => {
      clearInterval(heartbeat)
      requestChain = requestChain
        .then(() => session?.stop())
        .catch((error: unknown) => this.#reportError(toError(error)))
    })
    socket.on('error', (error) => this.#reportError(toError(error)))
  }

  async #route(
    message: ClientMessage,
    state: ConnectionState,
    send: (message: ServerMsg) => void,
  ): Promise<void> {
    switch (message.type) {
      case 'hello':
        state.setDeviceToken(message.deviceToken)
        send({
          type: 'welcome',
          paired: this.dependencies.isPaired?.(message.deviceToken) ?? false,
          demo: this.dependencies.demo,
          presets: [...this.dependencies.presets],
        })
        return
      case 'ping':
        send({ type: 'pong', t: message.t })
        return
      case 'session.start': {
        const preset = message.presetId
          ? this.dependencies.presets.find((candidate) => candidate.presetId === message.presetId)
          : undefined
        if (message.presetId && !preset) throw new Error(`Unknown preset: ${message.presetId}`)
        if (preset && preset.mode !== message.mode) {
          throw new Error(`Preset ${preset.presetId} requires ${preset.mode} mode`)
        }
        const topic = message.topic?.trim() || preset?.label
        if (!topic) throw new Error('A topic or presetId is required')
        const previous = state.getSession()
        if (previous) await previous.stop()
        state.replaceSession(undefined)
        const session = await this.dependencies.createSession(send, message.mode, preset?.presetId, state.getDeviceToken())
        state.replaceSession(session)
        await session.start({
          topic,
          candidateTopic: preset ? presetSearchTopic(preset.presetId) : topic,
          broadcastDelayMs: message.broadcastDelayMs,
        })
        return
      }
      case 'session.stop':
        await state.getSession()?.stop()
        state.replaceSession(undefined)
        return
      case 'call.act':
        send(await requireSession(state).act(message))
        return
      case 'market.mute':
        requireSession(state).muteMarket(message.marketId)
        return
      case 'topic.audio.begin': {
        if (!state.topicCapture) throw new Error('Topic audio is unavailable')
        state.topicCapture.begin()
        state.setCapturingTopic(true)
        return
      }
      case 'topic.audio.end': {
        if (!state.topicCapture || !state.getCapturingTopic()) {
          send({ type: 'topic.heard', text: 'Topic recording was not started' })
          return
        }
        state.setCapturingTopic(false)
        send({ type: 'topic.heard', text: await state.topicCapture.end() })
        return
      }
    }
  }
}

interface ConnectionState {
  getDeviceToken(): string | undefined
  setDeviceToken(value: string): void
  getSession(): DeviceSession | undefined
  replaceSession(session: DeviceSession | undefined): void
  topicCapture: TopicCapture | undefined
  getCapturingTopic(): boolean
  setCapturingTopic(value: boolean): void
}

function requireSession(state: ConnectionState): DeviceSession {
  const session = state.getSession()
  if (!session) throw new Error('No active session')
  return session
}

function rawDataToString(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  return data.toString('utf8')
}

function rawDataToBuffer(data: RawData): Buffer {
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data)
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

function presetSearchTopic(presetId: string): string {
  if (presetId === 'fed') return 'Federal Reserve'
  if (presetId === 'btc') return 'Bitcoin'
  return presetId
}
