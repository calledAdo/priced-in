import { EventEmitter } from 'node:events'
import type { SegmentListener, SttProvider, TranscriptSegment } from './types.js'

export class FakeSttProvider extends EventEmitter implements SttProvider {
  readonly audio: Buffer[] = []
  #started = false

  constructor(private readonly script: readonly TranscriptSegment[] = []) {
    super()
  }

  override on(event: 'segment', listener: SegmentListener): this {
    return super.on(event, listener)
  }

  async start(): Promise<void> {
    this.#started = true
    for (const segment of this.script) this.emitSegment(segment)
  }

  pushAudio(pcm: Buffer): void {
    if (!this.#started) return
    this.audio.push(Buffer.from(pcm))
  }

  async stop(): Promise<void> {
    this.#started = false
  }

  emitSegment(segment: TranscriptSegment): void {
    if (!this.#started) return
    this.emit('segment', { ...segment })
  }
}
