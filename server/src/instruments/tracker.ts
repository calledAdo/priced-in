import {
  computeVerdict,
  crossVenueRelation,
  toBpsTape,
  withNoiseFloor,
  type CallCard,
  type RelatedVerdict,
  type VerdictSnapshot,
} from '@pricedin/shared'
import { relatedInstruments } from './related.js'
import type {
  InstrumentFeed,
  InstrumentPoint,
  RelatedInstrument,
  RelatedTracker,
  RoutedAsset,
  ScoredAsset,
} from './types.js'

export class VerdictRelatedTracker implements RelatedTracker {
  readonly #calls = new Map<string, { call: CallCard; instruments: readonly RelatedInstrument[] }>()

  constructor(private readonly feed: InstrumentFeed) {}

  #routedAssets: readonly RoutedAsset[] | undefined

  setRoutedAssets(assets: readonly RoutedAsset[]): void {
    this.#routedAssets = assets.map((asset) => ({ ...asset }))
  }

  async attach(call: CallCard, scoredAssets?: readonly ScoredAsset[]): Promise<void> {
    const selected = scoredAssets && scoredAssets.length > 0
      ? scoredAssets.map(({ symbol, impact }) => ({
          venue: this.feed.venue,
          symbol,
          label: this.feed.label(symbol),
          link: 'related' as const,
          expectedDirection: impact >= 0 ? 'up' as const : 'down' as const,
          impact,
        }))
      : this.#routedAssets === undefined
      ? relatedInstruments({
          question: call.market.question,
          quote: call.quote,
          event: call.event,
          expectedDirection: call.expectedDirection,
        })
      : this.#routedAssets.map(({ symbol, direction }) => ({
          venue: this.feed.venue,
          symbol,
          label: this.feed.label(symbol),
          link: 'should_move' as const,
          expectedDirection: direction,
        }))
    const related = selected.map((instrument) => ({
      ...instrument,
      venue: this.feed.venue,
      label: this.feed.label(instrument.symbol),
    }))
    this.#calls.set(call.callId, { call, instruments: related })
    await Promise.all(related.map(({ symbol }) => this.feed.subscribe(symbol)))
  }

  snapshot(
    callId: string,
    primary: VerdictSnapshot,
    now: number,
  ): RelatedVerdict[] | undefined {
    const tracked = this.#calls.get(callId)
    if (!tracked || tracked.instruments.length === 0) return undefined
    const related = tracked.instruments.flatMap((instrument) => {
      const verdict = this.#snapshotInstrument(tracked.call, instrument, primary, now)
      return verdict ? [verdict] : []
    })
    return related.length > 0 ? related : undefined
  }

  close(): void {
    this.feed.close()
    this.#calls.clear()
    this.#routedAssets = undefined
  }

  #snapshotInstrument(
    call: CallCard,
    instrument: RelatedInstrument,
    primary: VerdictSnapshot,
    now: number,
  ): RelatedVerdict | undefined {
    const points = this.feed.points(instrument.symbol)
    const ref = priceAt(points, call.saidAt)
    const current = priceAt(points, Math.min(now, call.windowEndsAt))
    if (!ref || !current) return undefined
    const snapshot = computeVerdict({
      points: toBpsTape(points, ref.price),
      saidAt: call.saidAt,
      now,
      expectedDirection: instrument.expectedDirection,
      windowEndsAt: call.windowEndsAt,
    })
    if (!snapshot) return undefined
    const floored = withNoiseFloor(snapshot)
    return {
      ...instrument,
      priceNow: current.price,
      snapshot: floored,
      relation: crossVenueRelation(primary, floored),
      ...(instrument.impact === undefined ? {} : { impact: instrument.impact }),
    }
  }
}

function priceAt(points: readonly InstrumentPoint[], time: number): InstrumentPoint | undefined {
  let found: InstrumentPoint | undefined
  for (const point of points) {
    if (point.t > time) break
    found = point
  }
  return found
}
