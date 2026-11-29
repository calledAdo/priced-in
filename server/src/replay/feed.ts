import type { TapePoint } from '@pricedin/shared'
import type { MarketFeed } from '../markets/polymarket.js'
import { PriceTape } from '../markets/tape.js'
import type { ReplayClock } from './clock.js'

interface ReplayTapeState {
  readonly mapped: readonly TapePoint[]
  readonly tape: PriceTape
  nextIndex: number
}

export class ReplayFeed implements MarketFeed {
  readonly #states = new Map<string, ReplayTapeState>()
  readonly #subscribed = new Set<string>()
  #closed = false

  constructor(
    tapes: ReadonlyMap<string, readonly TapePoint[]>,
    recordedEventStartMs: number,
    private readonly clock: ReplayClock,
  ) {
    if (!Number.isFinite(recordedEventStartMs)) throw new RangeError('Invalid replay event start')
    for (const [tokenId, points] of tapes) {
      this.#states.set(tokenId, {
        mapped: points.map((point) => ({
          ...point,
          t: clock.virtualStartMs + (point.t - recordedEventStartMs),
        })),
        tape: new PriceTape(),
        nextIndex: 0,
      })
    }
  }

  async subscribe(tokenIds: string[]): Promise<void> {
    if (this.#closed) throw new Error('Replay feed is closed')
    for (const tokenId of tokenIds) {
      if (!this.#states.has(tokenId)) throw new Error(`Replay has no tape for token ${tokenId}`)
      this.#subscribed.add(tokenId)
      this.#reveal(tokenId)
    }
  }

  tape(tokenId: string): PriceTape {
    const state = this.#states.get(tokenId)
    if (!state) throw new Error(`Replay has no tape for token ${tokenId}`)
    if (this.#subscribed.has(tokenId)) this.#reveal(tokenId)
    return state.tape
  }

  close(): void {
    this.#closed = true
    this.#subscribed.clear()
  }

  #reveal(tokenId: string): void {
    const state = this.#states.get(tokenId)!
    const now = this.clock.now()
    while (state.mapped[state.nextIndex] && state.mapped[state.nextIndex]!.t <= now) {
      state.tape.push(state.mapped[state.nextIndex]!)
      state.nextIndex += 1
    }
  }
}
