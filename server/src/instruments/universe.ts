import { z } from 'zod'
import type { InstrumentUniverse } from './types.js'

const INFO_URL = 'https://api.hyperliquid.xyz/info'
const CACHE_MS = 60 * 60_000
const REQUEST_TIMEOUT_MS = 2_500
const MetaSchema = z.object({
  universe: z.array(z.object({ name: z.string().min(1) })),
})

export interface HyperliquidUniverseOptions {
  fetch?: typeof fetch
  now?: () => number
}

export class HyperliquidUniverse implements InstrumentUniverse {
  readonly #fetch: typeof fetch
  readonly #now: () => number
  #cached: { expiresAt: number; symbols: ReadonlySet<string> } | undefined
  #inFlight: Promise<ReadonlySet<string>> | undefined

  constructor(options: HyperliquidUniverseOptions = {}) {
    this.#fetch = options.fetch ?? fetch
    this.#now = options.now ?? Date.now
  }

  symbols(): Promise<ReadonlySet<string>> {
    const now = this.#now()
    if (this.#cached && this.#cached.expiresAt > now) return Promise.resolve(this.#cached.symbols)
    if (this.#inFlight) return this.#inFlight
    this.#inFlight = this.#load(now).finally(() => {
      this.#inFlight = undefined
    })
    return this.#inFlight
  }

  async #load(now: number): Promise<ReadonlySet<string>> {
    const response = await this.#fetch(INFO_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'meta' }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Hyperliquid meta returned HTTP ${response.status}`)
    const parsed = MetaSchema.parse(await response.json())
    const symbols = new Set(parsed.universe.map(({ name }) => name.toUpperCase()))
    this.#cached = { expiresAt: now + CACHE_MS, symbols }
    return symbols
  }
}
