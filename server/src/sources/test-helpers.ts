import type { SourceHttpClient } from './types.js'

export class FakeSourceHttpClient implements SourceHttpClient {
  readonly requests: Array<{ url: string; init?: RequestInit }> = []

  constructor(private readonly responses: ReadonlyMap<string, string | unknown>) {}

  async text(url: string, init?: RequestInit): Promise<string> {
    this.requests.push({ url, init })
    const value = this.responses.get(url)
    if (typeof value !== 'string') throw new Error(`No text fixture for ${url}`)
    return value
  }

  async json(url: string, init?: RequestInit): Promise<unknown> {
    this.requests.push({ url, init })
    if (!this.responses.has(url)) throw new Error(`No JSON fixture for ${url}`)
    return this.responses.get(url)
  }
}
