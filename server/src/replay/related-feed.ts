import type { InstrumentFeed, InstrumentPoint } from '../instruments/types.js'
import type { ReplayClock } from './clock.js'
import type { ReplayRelatedInstrument } from './load.js'

interface RelatedState {
  readonly label: string
  readonly mapped: readonly InstrumentPoint[]
  readonly revealed: InstrumentPoint[]
  nextIndex: number
}

export class ReplayRelatedFeed implements InstrumentFeed {
  readonly venue = 'binance' as const
  readonly #states = new Map<string, RelatedState>()
  readonly #subscribed = new Set<string>()
  #closed = false

  constructor(
    instruments: readonly ReplayRelatedInstrument[],
    recordedEventStartMs: number,
    private readonly clock: ReplayClock,
  ) {
    if (!Number.isFinite(recordedEventStartMs)) throw new RangeError('Invalid replay event start')
    for (const instrument of instruments) {
      if (this.#states.has(instrument.symbol)) {
        throw new Error(`Duplicate related replay instrument ${instrument.symbol}`)
      }
      this.#states.set(instrument.symbol, {
        label: instrument.label,
        mapped: instrument.points.map((point) => ({
          ...point,
          t: clock.virtualStartMs + (point.t - recordedEventStartMs),
        })),
        revealed: [],
        nextIndex: 0,
      })
    }
  }

  label(symbol: string): string {
    return this.#states.get(symbol)?.label ?? `${symbol} spot`
  }

  async subscribe(symbol: string): Promise<void> {
    if (this.#closed) throw new Error('Related replay feed is closed')
    if (!this.#states.has(symbol)) throw new Error(`Replay has no related instrument ${symbol}`)
    this.#subscribed.add(symbol)
    this.#reveal(symbol)
  }

  points(symbol: string): readonly InstrumentPoint[] {
    const state = this.#states.get(symbol)
    if (!state) throw new Error(`Replay has no related instrument ${symbol}`)
    if (this.#subscribed.has(symbol)) this.#reveal(symbol)
    return state.revealed
  }

  close(): void {
    this.#closed = true
    this.#subscribed.clear()
  }

  #reveal(symbol: string): void {
    const state = this.#states.get(symbol)!
    const now = this.clock.now()
    while (state.mapped[state.nextIndex] && state.mapped[state.nextIndex]!.t <= now) {
      state.revealed.push(state.mapped[state.nextIndex]!)
      state.nextIndex += 1
    }
  }
}
