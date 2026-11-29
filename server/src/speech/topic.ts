const TOPIC_URL =
  'https://api.deepgram.com/v1/listen?model=nova-3&encoding=linear16&sample_rate=16000'

type Fetch = typeof fetch

export interface TopicCapture {
  begin(): void
  pushAudio(pcm: Buffer): void
  end(): Promise<string>
}

export class DeepgramTopicCapture implements TopicCapture {
  readonly #chunks: Buffer[] = []
  #recording = false

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {
    if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for topic transcription')
  }

  begin(): void {
    this.#chunks.length = 0
    this.#recording = true
  }

  pushAudio(pcm: Buffer): void {
    if (this.#recording && pcm.length > 0) this.#chunks.push(Buffer.from(pcm))
  }

  async end(): Promise<string> {
    if (!this.#recording) return 'Topic recording was not started'
    this.#recording = false
    const audio = Buffer.concat(this.#chunks)
    this.#chunks.length = 0
    if (audio.length === 0) return 'No topic audio was received'

    const response = await this.fetchImpl(TOPIC_URL, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.apiKey}`,
        'Content-Type': 'audio/raw',
      },
      body: audio,
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) throw new Error(`Deepgram topic transcription failed with HTTP ${response.status}`)
    const payload: unknown = await response.json()
    const transcript = readTranscript(payload)
    return transcript || 'No topic was heard; please try again'
  }
}

export class UnavailableTopicCapture implements TopicCapture {
  begin(): void {}
  pushAudio(_pcm: Buffer): void {}
  async end(): Promise<string> {
    return 'Topic speech is unavailable: set DEEPGRAM_API_KEY (disabled in DEMO)'
  }
}

function readTranscript(payload: unknown): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.results)) return undefined
  const channels = payload.results.channels
  if (!Array.isArray(channels) || !isRecord(channels[0])) return undefined
  const alternatives = channels[0].alternatives
  if (!Array.isArray(alternatives) || !isRecord(alternatives[0])) return undefined
  const transcript = alternatives[0].transcript
  return typeof transcript === 'string' ? transcript.trim() : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
