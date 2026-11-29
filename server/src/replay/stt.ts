import { EventEmitter } from 'node:events'
import type { SttProvider, TranscriptSegment } from '../speech/types.js'
import type { ReplaySegment } from './load.js'
import type { ReplayClock } from './clock.js'

export class ReplayStt implements SttProvider {
  readonly #events = new EventEmitter()
  readonly #timers = new Set<ReturnType<typeof setTimeout>>()
  #started = false
  #stopped = false

  constructor(
    private readonly segments: readonly ReplaySegment[],
    private readonly clock: ReplayClock,
  ) {}

  async start(): Promise<void> {
    if (this.#started) throw new Error('Replay STT has already started')
    this.#started = true
    for (const segment of this.segments) {
      const emitAt = this.clock.virtualStartMs + segment.endMs
      const timer = setTimeout(() => {
        this.#timers.delete(timer)
        if (this.#stopped) return
        this.#events.emit('segment', {
          text: segment.text,
          isFinal: true,
          startMs: this.clock.virtualStartMs + segment.startMs,
          endMs: emitAt,
        } satisfies TranscriptSegment)
      }, this.clock.realDelayUntil(emitAt))
      this.#timers.add(timer)
    }
  }

  pushAudio(_pcm: Buffer): void {
    // Replay transcript timing is authoritative; live microphone frames are ignored.
  }

  async stop(): Promise<void> {
    this.#stopped = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
  }

  on(event: 'segment', listener: (segment: TranscriptSegment) => void): this {
    this.#events.on(event, listener)
    return this
  }
}
