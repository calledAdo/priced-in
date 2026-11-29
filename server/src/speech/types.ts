export interface TranscriptSegment {
  text: string
  isFinal: boolean
  startMs: number
  endMs: number
  /** Deepgram word timestamps, converted to wall-clock milliseconds. */
  words?: TranscriptWord[]
}

export interface TranscriptWord {
  text: string
  start: number
  end: number
  confidence: number
}

export type SegmentListener = (segment: TranscriptSegment) => void

export interface SttProvider {
  start(): Promise<void>
  pushAudio(pcm: Buffer): void
  stop(): Promise<void>
  on(event: 'segment', listener: SegmentListener): this
}
