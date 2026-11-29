import type { CandidateMarket } from '@pricedin/shared'
import type { AiClient } from '../ai/index.js'
import type { InstrumentUniverse, RoutedAsset } from '../instruments/types.js'
import { MarketFinder, type MarketFinderApi, type MarketSearch } from './finder.js'

export interface MarketRouteResult {
  candidates: CandidateMarket[]
  assets: RoutedAsset[]
}

export interface MarketRouter {
  readonly mode?: 'ai' | 'keyword'
  route(text: string): Promise<MarketRouteResult>
}

export interface OpenMarketRouterOptions {
  finder: MarketFinderApi
  deadlineMs?: number
  mode?: 'ai' | 'keyword'
}

/** Compatibility shape for isolated callers; process wiring supplies a shared finder. */
export interface LegacyOpenMarketRouterOptions {
  aiClient?: AiClient
  aiTimeoutMs?: number
  search: MarketSearch
  universe: InstrumentUniverse
  now?: () => number
  reportError?: (error: Error) => void
}

export class OpenMarketRouter implements MarketRouter {
  readonly mode: 'ai' | 'keyword'
  readonly #finder: MarketFinderApi
  readonly #deadlineMs: number

  constructor(options: OpenMarketRouterOptions | LegacyOpenMarketRouterOptions) {
    if ('finder' in options) {
      this.#finder = options.finder
      this.#deadlineMs = options.deadlineMs ?? 6_000
      this.mode = options.mode ?? 'ai'
      return
    }
    this.#finder = new MarketFinder({
      ...options,
      search: (query) => options.search(query),
      reportError: options.reportError ?? (() => undefined),
    })
    this.#deadlineMs = options.aiTimeoutMs ?? 6_000
    this.mode = options.aiClient ? 'ai' : 'keyword'
  }

  async route(text: string): Promise<MarketRouteResult> {
    const { candidates, assets } = await this.#finder.find(text, { deadlineMs: this.#deadlineMs })
    return { candidates, assets }
  }
}
