import { EventEmitter } from 'node:events'
import type { ServerMsg } from '@pricedin/shared'
import type { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeviceSession } from './gateway.js'
import { validateClientFrame, WebSocketGateway } from './gateway.js'

class FakeSocket extends EventEmitter {
  readonly OPEN = 1
  readyState = this.OPEN
  readonly sent: ServerMsg[] = []
  terminated = false

  send(value: string): void {
    this.sent.push(JSON.parse(value) as ServerMsg)
  }

  terminate(): void {
    this.terminated = true
  }
}

afterEach(() => vi.useRealTimers())

describe('validateClientFrame', () => {
  it('accepts protocol messages and applies schema defaults', () => {
    const result = validateClientFrame(
      Buffer.from(JSON.stringify({ type: 'session.start', presetId: 'fed', mode: 'live' })),
    )
    expect(result).toEqual({
      success: true,
      message: {
        type: 'session.start',
        presetId: 'fed',
        mode: 'live',
        broadcastDelayMs: 0,
      },
    })
  })

  it.each([
    ['malformed JSON', Buffer.from('{')],
    ['unknown message type', Buffer.from('{"type":"explode"}')],
    [
      'invalid action key',
      Buffer.from(
        JSON.stringify({ type: 'call.act', callId: 'c', action: 'log', idempotencyKey: 'short' }),
      ),
    ],
  ])('rejects %s without throwing', (_label, frame) => {
    expect(validateClientFrame(frame).success).toBe(false)
  })

  it('routes hello, session start, and binary audio to one device session', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket()
    const session: DeviceSession = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      pushAudio: vi.fn(),
      muteMarket: vi.fn(),
      act: async (request) => ({
        type: 'call.receipt',
        callId: request.callId,
        idempotencyKey: request.idempotencyKey,
        status: 'ok' as const,
        detail: 'call logged',
      }),
    }
    const gateway = new WebSocketGateway({
      demo: true,
      presets: [{ presetId: 'btc', label: 'Crypto: Bitcoin', mode: 'live' }],
      createSession: () => session,
    })
    gateway.handleConnection(socket as unknown as WebSocket)

    socket.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'hello', deviceToken: 'device-123', appVersion: '1' })),
      false,
    )
    socket.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'session.start', presetId: 'btc', mode: 'live' })),
      false,
    )
    socket.emit('message', Buffer.from([1, 2, 3]), true)
    await flushPromises()

    expect(socket.sent[0]).toMatchObject({ type: 'welcome', demo: true })
    expect(session.start).toHaveBeenCalledWith({
      topic: 'Crypto: Bitcoin',
      candidateTopic: 'Bitcoin',
      broadcastDelayMs: 0,
    })
    expect(session.pushAudio).toHaveBeenCalledWith(Buffer.from([1, 2, 3]))
    socket.emit('close')
  })

  it('stops and replaces the session on start, allowing start-stop-start calls', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket()
    const sessions: DeviceSession[] = []
    const gateway = new WebSocketGateway({
      demo: true,
      presets: [],
      createSession: (sink) => {
        const sequence = sessions.length + 1
        const session: DeviceSession = {
          start: vi.fn(async () => {
            sink({
              type: 'call.new',
              call: {
                callId: `call-${sequence}`,
                sessionId: `session-${sequence}`,
                saidAt: 1,
                quote: 'Bitcoin will rise.',
                event: 'Bitcoin rises',
                expectedDirection: 'up',
                market: { marketId: 'btc', question: 'Will Bitcoin rise?', yesTokenId: 'yes' },
                windowEndsAt: 60_001,
                snapshot: {
                  verdict: 'UNPRICED',
                  priceAtQuote: 50,
                  priceNow: 50,
                  movePts: 0,
                  noisePts: 0.5,
                  z: 0,
                  spreadPts: 1,
                  final: false,
                },
              },
            })
          }),
          stop: vi.fn(async () => undefined),
          pushAudio: vi.fn(),
          muteMarket: vi.fn(),
          act: async (request) => ({
            type: 'call.receipt',
            callId: request.callId,
            idempotencyKey: request.idempotencyKey,
            status: 'ok',
            detail: 'logged',
          }),
        }
        sessions.push(session)
        return session
      },
    })
    gateway.handleConnection(socket as unknown as WebSocket)

    const start = JSON.stringify({ type: 'session.start', topic: 'Bitcoin', mode: 'live' })
    socket.emit('message', Buffer.from(start), false)
    await flushPromises()
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'session.stop' })), false)
    await flushPromises()
    socket.emit('message', Buffer.from(start), false)
    await flushPromises()

    expect(sessions).toHaveLength(2)
    expect(sessions[0]?.stop).toHaveBeenCalled()
    expect(socket.sent.filter((message) => message.type === 'call.new')).toHaveLength(2)
    socket.emit('close')
  })

  it('passes the hello device token into session creation', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket()
    const seen: (string | undefined)[] = []
    const gateway = new WebSocketGateway({
      demo: true,
      presets: [],
      createSession: (_sink, _mode, _presetId, deviceToken) => {
        seen.push(deviceToken)
        return {
          start: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          pushAudio: vi.fn(),
          muteMarket: vi.fn(),
          act: async (request) => ({ type: 'call.receipt', callId: request.callId, idempotencyKey: request.idempotencyKey, status: 'ok', detail: 'ok' }),
        }
      },
    })
    gateway.handleConnection(socket as unknown as WebSocket)
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'hello', deviceToken: 'device-abc-123', appVersion: 't' })), false)
    await flushPromises()
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'session.start', topic: 'Bitcoin', mode: 'live' })), false)
    await flushPromises()
    expect(seen).toEqual(['device-abc-123'])
    socket.emit('close')
  })

  it('routes push-to-talk audio to topic capture and emits topic.heard', async () => {
    vi.useFakeTimers()
    const socket = new FakeSocket()
    const topicCapture = {
      begin: vi.fn(),
      pushAudio: vi.fn(),
      end: vi.fn(async () => 'Federal Reserve meeting'),
    }
    const gateway = new WebSocketGateway({
      demo: true,
      presets: [],
      createSession: () => { throw new Error('not used') },
      createTopicCapture: () => topicCapture,
    })
    gateway.handleConnection(socket as unknown as WebSocket)

    socket.emit('message', Buffer.from(JSON.stringify({ type: 'topic.audio.begin' })), false)
    socket.emit('message', Buffer.from([1, 2]), true)
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'topic.audio.end' })), false)
    await flushPromises()

    expect(topicCapture.begin).toHaveBeenCalled()
    expect(topicCapture.pushAudio).toHaveBeenCalledWith(Buffer.from([1, 2]))
    expect(socket.sent).toContainEqual({ type: 'topic.heard', text: 'Federal Reserve meeting' })
    socket.emit('close')
  })
})

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
}
