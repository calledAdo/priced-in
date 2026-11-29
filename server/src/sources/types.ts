import type { ClaimSource } from '@pricedin/shared'

export interface ClaimContext {
  text: string
  quote: string
  saidAt: number
  presetId?: string
  marketQuestion: string
  mode: 'live' | 'replay' | 'group'
}

export interface ClaimConfirmer {
  name: string
  confirm(context: ClaimContext): Promise<ClaimSource | undefined>
}

export interface SourceHttpClient {
  text(url: string, init?: RequestInit): Promise<string>
  json(url: string, init?: RequestInit): Promise<unknown>
}

export class FetchSourceHttpClient implements SourceHttpClient {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async text(url: string, init?: RequestInit): Promise<string> {
    const response = await this.fetchImpl(url, init)
    if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
    return response.text()
  }

  async json(url: string, init?: RequestInit): Promise<unknown> {
    const response = await this.fetchImpl(url, init)
    if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
    return response.json() as Promise<unknown>
  }
}
