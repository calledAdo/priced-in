import { describe, expect, it, vi } from 'vitest'
import type { ServerMsg } from '@pricedin/shared'
import { AppSocket, serverWebSocketUrl, type StorageLike, type WebSocketLike } from './socket.js'

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>()
  getItem(key: string): string | null {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value)
  }
}

class FakeSocket implements WebSocketLike {
  readyState = 0
  readonly sent: (string | ArrayBuffer | ArrayBufferView)[] = []
  private readonly listeners = new Map<string, ((event: never) => void)[]>()
  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data)
  }
  close(): void {
    this.readyState = 3
  }
  emit(type: string, event: unknown = undefined): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never)
  }
}

describe('AppSocket', () => {
  it('persists disconnected actions, resends on open, and drops them on receipt', () => {
    const storage = new MemoryStorage()
    const fake = new FakeSocket()
    let pendingDuringReceipt: ReturnType<AppSocket['findPendingAction']> = undefined
    const onMessage = vi.fn((message: ServerMsg) => {
      if (message.type === 'call.receipt') pendingDuringReceipt = socket.findPendingAction(message.idempotencyKey)
    })
    const socket = new AppSocket({
      url: 'ws://localhost:8788/ws',
      deviceToken: 'device-token',
      appVersion: 'test',
      onMessage,
      storage,
      webSocketFactory: () => fake,
    })
    socket.send({ type: 'call.act', callId: 'call-1', action: 'paper_yes', idempotencyKey: 'action-key-1' })
    socket.connect()
    fake.readyState = 1
    fake.emit('open')

    expect(fake.sent.map(String)).toEqual([
      JSON.stringify({ type: 'hello', deviceToken: 'device-token', appVersion: 'test' }),
      JSON.stringify({ type: 'call.act', callId: 'call-1', action: 'paper_yes', idempotencyKey: 'action-key-1' }),
    ])

    fake.emit('message', {
      data: JSON.stringify({ type: 'call.receipt', callId: 'call-1', idempotencyKey: 'action-key-1', status: 'ok', detail: 'paper YES $20 @ 41.0' }),
    })
    expect(pendingDuringReceipt).toMatchObject({ callId: 'call-1', action: 'paper_yes' })
    expect(socket.findPendingAction('action-key-1')).toBeUndefined()
    expect(storage.values.get('pricedin.pendingActions')).toBe('[]')
    expect(onMessage).toHaveBeenCalledOnce()
    socket.stop()
  })

  it('derives the ws endpoint from http and https origins', () => {
    expect(serverWebSocketUrl('http://localhost:8787')).toBe('ws://localhost:8787/ws')
    expect(serverWebSocketUrl('https://example.test/base/')).toBe('wss://example.test/base/ws')
  })

  it('uses exponential reconnect delays capped at ten seconds', () => {
    const sockets: FakeSocket[] = []
    const scheduled: { callback: () => void; delay: number }[] = []
    const socket = new AppSocket({
      url: 'ws://localhost:8788/ws',
      deviceToken: 'device-token',
      appVersion: 'test',
      onMessage: () => undefined,
      storage: new MemoryStorage(),
      random: () => 0.5,
      webSocketFactory: () => {
        const fake = new FakeSocket()
        sockets.push(fake)
        return fake
      },
      setTimeoutFn: ((callback: () => void, delay?: number) => {
        scheduled.push({ callback, delay: delay ?? 0 })
        return scheduled.length as unknown as ReturnType<typeof setTimeout>
      }) as typeof setTimeout,
    })
    socket.connect()
    for (let attempt = 0; attempt < 7; attempt += 1) {
      sockets[attempt]!.emit('close')
      scheduled[attempt]!.callback()
    }
    expect(scheduled.map(({ delay }) => delay)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000])
    socket.stop()
  })
})
