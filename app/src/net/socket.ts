import { ClientMsg, ServerMsg, type ServerMsg as ServerMessage } from '@pricedin/shared'

const PENDING_STORAGE_KEY = 'pricedin.pendingActions'
const PING_INTERVAL_MS = 10_000
const MAX_RECONNECT_MS = 10_000

interface MessageEventLike {
  data: unknown
}

interface CloseEventLike {
  code?: number
  reason?: string
}

export interface WebSocketLike {
  readonly readyState: number
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: MessageEventLike) => void): void
  addEventListener(type: 'close', listener: (event: CloseEventLike) => void): void
  addEventListener(type: 'error', listener: () => void): void
  send(data: string | ArrayBuffer | ArrayBufferView): void
  close(): void
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface SocketOptions {
  url: string
  deviceToken: string
  appVersion: string
  onMessage: (message: ServerMessage) => void
  onError?: (error: unknown) => void
  webSocketFactory?: (url: string) => WebSocketLike
  storage?: StorageLike
  random?: () => number
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
  setIntervalFn?: typeof setInterval
  clearIntervalFn?: typeof clearInterval
}

export class AppSocket {
  private socket?: WebSocketLike
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private pingTimer?: ReturnType<typeof setInterval>
  private reconnectAttempt = 0
  private stopped = true
  private pending: ClientCallAction[]
  private readonly onError: (error: unknown) => void
  private readonly factory: (url: string) => WebSocketLike
  private readonly storage: StorageLike
  private readonly random: () => number
  private readonly setTimeoutFn: typeof setTimeout
  private readonly clearTimeoutFn: typeof clearTimeout
  private readonly setIntervalFn: typeof setInterval
  private readonly clearIntervalFn: typeof clearInterval

  constructor(private readonly options: SocketOptions) {
    this.onError = options.onError ?? console.error
    this.factory = options.webSocketFactory ?? ((url) => new WebSocket(url))
    this.storage = options.storage ?? localStorage
    this.random = options.random ?? Math.random
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout
    this.setIntervalFn = options.setIntervalFn ?? setInterval
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval
    this.pending = loadPending(this.storage, this.onError)
  }

  connect(): void {
    if (!this.stopped) return
    this.stopped = false
    this.open()
  }

  reconnectNow(): void {
    if (this.stopped) {
      this.connect()
      return
    }
    this.clearReconnect()
    this.socket?.close()
    this.open()
  }

  stop(): void {
    this.stopped = true
    this.clearReconnect()
    this.stopPing()
    this.socket?.close()
    this.socket = undefined
  }

  send(message: ClientMsg): boolean {
    const parsed = ClientMsg.parse(message)
    if (parsed.type === 'call.act') this.remember(parsed)
    return this.sendJson(parsed)
  }

  sendAudio(frame: Uint8Array): boolean {
    if (!this.isOpen() || frame.byteLength === 0) return false
    this.socket!.send(frame)
    return true
  }

  sendHello(): boolean {
    return this.sendJson({ type: 'hello', deviceToken: this.options.deviceToken, appVersion: this.options.appVersion })
  }

  findPendingAction(idempotencyKey: string): ClientCallAction | undefined {
    return this.pending.find((action) => action.idempotencyKey === idempotencyKey)
  }

  private open(): void {
    if (this.stopped) return
    const socket = this.factory(this.options.url)
    this.socket = socket
    socket.addEventListener('open', () => this.handleOpen(socket))
    socket.addEventListener('message', (event) => this.handleMessage(event))
    socket.addEventListener('close', () => this.handleClose(socket))
    socket.addEventListener('error', () => this.onError(new Error('WebSocket transport error')))
  }

  private handleOpen(socket: WebSocketLike): void {
    if (socket !== this.socket || this.stopped) return
    this.reconnectAttempt = 0
    this.sendHello()
    for (const action of this.pending) this.sendJson(action)
    this.stopPing()
    this.pingTimer = this.setIntervalFn(() => {
      this.sendJson({ type: 'ping', t: Date.now() })
    }, PING_INTERVAL_MS)
  }

  private handleMessage(event: MessageEventLike): void {
    if (typeof event.data !== 'string') {
      this.onError(new Error('Received a non-text server message'))
      return
    }
    let value: unknown
    try {
      value = JSON.parse(event.data)
    } catch (error) {
      this.onError(new Error(`Invalid server JSON: ${errorMessage(error)}`))
      return
    }
    const result = ServerMsg.safeParse(value)
    if (!result.success) {
      this.onError(new Error(`Invalid server message: ${result.error.message}`))
      return
    }
    if (result.data.type === 'call.receipt') {
      try {
        this.options.onMessage(result.data)
      } finally {
        this.forget(result.data.idempotencyKey)
      }
      return
    }
    this.options.onMessage(result.data)
  }

  private handleClose(socket: WebSocketLike): void {
    if (socket !== this.socket) return
    this.socket = undefined
    this.stopPing()
    if (this.stopped || this.reconnectTimer) return
    const exponential = Math.min(MAX_RECONNECT_MS, 500 * 2 ** this.reconnectAttempt)
    this.reconnectAttempt += 1
    const jittered = Math.min(MAX_RECONNECT_MS, Math.round(exponential * (0.5 + this.random())))
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = undefined
      this.open()
    }, jittered)
  }

  private sendJson(message: ClientMsg): boolean {
    if (!this.isOpen()) return false
    this.socket!.send(JSON.stringify(message))
    return true
  }

  private isOpen(): boolean {
    return this.socket?.readyState === 1
  }

  private remember(action: ClientCallAction): void {
    const existing = this.pending.findIndex((pending) => pending.idempotencyKey === action.idempotencyKey)
    if (existing >= 0) this.pending[existing] = action
    else this.pending.push(action)
    this.persistPending()
  }

  private forget(idempotencyKey: string): void {
    this.pending = this.pending.filter((action) => action.idempotencyKey !== idempotencyKey)
    this.persistPending()
  }

  private persistPending(): void {
    try {
      this.storage.setItem(PENDING_STORAGE_KEY, JSON.stringify(this.pending))
    } catch (error) {
      this.onError(new Error(`Could not persist pending actions: ${errorMessage(error)}`))
    }
  }

  private stopPing(): void {
    if (this.pingTimer) this.clearIntervalFn(this.pingTimer)
    this.pingTimer = undefined
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) this.clearTimeoutFn(this.reconnectTimer)
    this.reconnectTimer = undefined
  }
}

type ClientCallAction = Extract<ClientMsg, { type: 'call.act' }>

function loadPending(storage: StorageLike, onError: (error: unknown) => void): ClientCallAction[] {
  try {
    const raw = storage.getItem(PENDING_STORAGE_KEY)
    if (!raw) return []
    const values: unknown = JSON.parse(raw)
    if (!Array.isArray(values)) throw new Error('pending action data is not an array')
    return values.flatMap((value) => {
      const result = ClientMsg.safeParse(value)
      return result.success && result.data.type === 'call.act' ? [result.data] : []
    })
  } catch (error) {
    onError(new Error(`Could not restore pending actions: ${errorMessage(error)}`))
    return []
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function serverWebSocketUrl(serverUrl: string): string {
  const url = new URL(serverUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('VITE_SERVER_URL must use http or https')
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `${url.pathname.replace(/\/$/, '')}/ws`
  url.search = ''
  url.hash = ''
  return url.toString()
}
