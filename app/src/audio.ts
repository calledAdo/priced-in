export const AUDIO_BATCH_BYTES = 6_400

export function pcmRms(pcm: Uint8Array): number {
  const sampleCount = Math.floor(pcm.byteLength / 2)
  if (sampleCount === 0) return 0
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2)
  let sumSquares = 0
  for (let index = 0; index < sampleCount; index += 1) {
    const normalized = view.getInt16(index * 2, true) / 32_768
    sumSquares += normalized * normalized
  }
  return Math.sqrt(sumSquares / sampleCount)
}

export function levelBar(rms: number, width = 8): string {
  const normalized = Math.max(0, Math.min(1, rms * 6))
  const filled = Math.min(width, Math.floor(normalized * (width + 1)))
  return `${'━'.repeat(filled)}${'─'.repeat(width - filled)}`
}

export class AudioBatcher {
  private chunks: Uint8Array[] = []
  private bytes = 0

  constructor(
    private readonly send: (frame: Uint8Array) => boolean,
    private readonly batchBytes = AUDIO_BATCH_BYTES,
  ) {}

  add(frame: Uint8Array): void {
    if (frame.byteLength === 0) return
    this.chunks.push(frame.slice())
    this.bytes += frame.byteLength
    if (this.bytes >= this.batchBytes) this.flush()
  }

  flush(): void {
    if (this.bytes === 0) return
    const combined = new Uint8Array(this.bytes)
    let offset = 0
    for (const chunk of this.chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    this.send(combined)
    this.clear()
  }

  clear(): void {
    this.chunks = []
    this.bytes = 0
  }
}
