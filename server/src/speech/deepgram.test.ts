import { readFile } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import WebSocket, { type ClientOptions } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeepgramStt, deepgramMessageToSegment } from './deepgram.js'

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING
  readonly sent: Array<Buffer | string> = []

  send(data: Buffer | string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }

  open(): void {
    this.readyState = WebSocket.OPEN
    this.emit('open')
  }
}

afterEach(() => vi.useRealTimers())

describe('deepgramMessageToSegment', () => {
  it('maps a documented Results response onto the stream wall-clock anchor', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/deepgram-result.json', import.meta.url), 'utf8'),
    ) as unknown

    expect(deepgramMessageToSegment(fixture, 1_700_000_000_000)).toEqual({
      text: 'We are prepared to cut rates.',
      isFinal: true,
      startMs: 1_700_000_002_250,
      endMs: 1_700_000_004_000,
      words: [
        { text: 'we', start: 1_700_000_002_250, end: 1_700_000_002_410, confidence: 0.99 },
        { text: 'rates', start: 1_700_000_003_610, end: 1_700_000_004_000, confidence: 0.97 },
      ],
    })
  })

  it('keeps low per-word confidence values for the session gate', async () => {
    const fixture = JSON.parse(
      await readFile(new URL('./__fixtures__/deepgram-low-confidence.json', import.meta.url), 'utf8'),
    ) as unknown
    const parsed = deepgramMessageToSegment(fixture, 1_700_000_000_000)
    expect(parsed?.words?.find(({ text }) => text === '50')?.confidence).toBe(0.31)
    expect(parsed?.words?.find(({ text }) => text === 'fed')?.confidence).toBe(0.42)
  })

  it('ignores metadata and empty transcript frames', () => {
    expect(deepgramMessageToSegment({ type: 'Metadata' }, 0)).toBeUndefined()
    expect(
      deepgramMessageToSegment(
        {
          type: 'Results',
          start: 0,
          duration: 1,
          channel: { alternatives: [{ transcript: '' }] },
        },
        0,
      ),
    ).toBeUndefined()
  })

  it('authenticates, keeps idle streams alive, reconnects with a byte-duration anchor, and closes cleanly', async () => {
    vi.useFakeTimers()
    let now = 1_700_000_000_000
    const sockets: FakeSocket[] = []
    const options: ClientOptions[] = []
    const socketFactory = (_url: string, socketOptions: ClientOptions): WebSocket => {
      const socket = new FakeSocket()
      sockets.push(socket)
      options.push(socketOptions)
      queueMicrotask(() => socket.open())
      return socket as unknown as WebSocket
    }
    const reports: string[] = []
    const stt = new DeepgramStt('secret', {
      socketFactory,
      now: () => now,
      report: (message) => reports.push(message),
    })
    const segments: Array<{ startMs: number; endMs: number }> = []
    stt.on('segment', (segment) => segments.push(segment))

    await stt.start()
    expect(options[0]?.headers).toMatchObject({ Authorization: 'Token secret' })
    stt.pushAudio(Buffer.alloc(32_000))
    now += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sockets[0]?.sent).toContain(JSON.stringify({ type: 'KeepAlive' }))

    sockets[0]!.close()
    stt.pushAudio(Buffer.alloc(16_000))
    expect(reports).toContain('Deepgram disconnected; dropping audio until the stream reconnects')
    await vi.advanceTimersByTimeAsync(1_000)
    sockets[1]!.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'Results',
          start: 0,
          duration: 0.25,
          is_final: true,
          channel: { alternatives: [{ transcript: 'Reconnected.' }] },
        }),
      ),
    )
    expect(segments.at(-1)).toMatchObject({
      startMs: 1_700_000_001_500,
      endMs: 1_700_000_001_750,
    })

    await stt.stop()
    expect(sockets[1]?.sent).toContain(JSON.stringify({ type: 'CloseStream' }))
  })
})
