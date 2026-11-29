export interface PairCode {
  code: string
  expiresAt: number
  botUsername?: string
}

export interface PairingGateway {
  requestCode(): Promise<PairCode>
}

export class HttpPairingGateway implements PairingGateway {
  constructor(
    private readonly serverUrl: string,
    private readonly deviceToken: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async requestCode(): Promise<PairCode> {
    const endpoint = `${this.serverUrl.replace(/\/$/, '')}/api/pair`
    const response = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: this.deviceToken }),
    })
    if (!response.ok) throw new Error(`Pairing request failed with HTTP ${response.status}`)

    let value: unknown
    try {
      value = await response.json()
    } catch (error) {
      throw new Error(`Pairing response was not JSON: ${errorMessage(error)}`)
    }
    return parsePairCode(value)
  }
}

function parsePairCode(value: unknown): PairCode {
  if (!value || typeof value !== 'object') throw new Error('Pairing response must be an object')
  const record = value as Record<string, unknown>
  if (typeof record.code !== 'string' || !/^\d{6}$/.test(record.code)) {
    throw new Error('Pairing response code must be six digits')
  }
  const expiresAt = parseExpiry(record.expiresAt)
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) throw new Error('Pairing response expiresAt is invalid')
  const botUsername =
    typeof record.botUsername === 'string' && /^[A-Za-z0-9_]{5,32}$/.test(record.botUsername) ? record.botUsername : undefined
  return { code: record.code, expiresAt, ...(botUsername ? { botUsername } : {}) }
}

function parseExpiry(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value !== 'string') return Number.NaN
  const numeric = Number(value)
  if (Number.isFinite(numeric)) return numeric
  return Date.parse(value)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
