import type { CallCard, Direction, RelatedVerdict, VerdictSnapshot, Venue } from '@pricedin/shared'

export interface InstrumentPoint {
  t: number
  price: number
}

export interface RelatedInstrument {
  venue: Venue
  symbol: string
  label: string
  link: 'should_move' | 'related'
  expectedDirection: Direction
  impact?: number
}

export interface RoutedAsset {
  symbol: string
  direction: Direction
}

export interface ScoredAsset {
  symbol: string
  impact: number
}

export interface InstrumentUniverse {
  symbols(): Promise<ReadonlySet<string>>
}

export interface InstrumentFeed {
  readonly venue: Venue
  label(symbol: string): string
  subscribe(symbol: string): Promise<void>
  points(symbol: string): readonly InstrumentPoint[]
  close(): void
}

export interface RelatedTracker {
  setRoutedAssets?(assets: readonly RoutedAsset[]): void
  attach(call: CallCard, scoredAssets?: readonly ScoredAsset[]): Promise<void>
  snapshot(callId: string, primary: VerdictSnapshot, now: number): RelatedVerdict[] | undefined
  close(): void
}
