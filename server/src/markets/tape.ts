import { midAt, noisePts, type TapePoint } from '@pricedin/shared'

const DEFAULT_RETENTION_MS = 2 * 60 * 60_000

export class PriceTape {
  readonly #points: TapePoint[] = []

  constructor(private readonly retentionMs = DEFAULT_RETENTION_MS) {
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new RangeError('retentionMs must be a positive finite number')
    }
  }

  push(point: TapePoint): void {
    if (!isValidPoint(point)) throw new TypeError('Invalid tape point')

    const insertionIndex = upperBound(this.#points, point.t)
    this.#points.splice(insertionIndex, 0, { ...point })

    const newestAt = this.#points.at(-1)?.t
    if (newestAt === undefined) return
    const keepFrom = newestAt - this.retentionMs
    const firstKept = lowerBound(this.#points, keepFrom)
    if (firstKept > 0) this.#points.splice(0, firstKept)
  }

  points(): readonly TapePoint[] {
    return this.#points.map((point) => ({ ...point }))
  }

  latest(): TapePoint | undefined {
    const point = this.#points.at(-1)
    return point ? { ...point } : undefined
  }

  midAt(t: number): TapePoint | undefined {
    const point = midAt(this.#points, t)
    return point ? { ...point } : undefined
  }

  noisePts(end: number, lookbackMs?: number, stepMs?: number): number {
    return noisePts(this.#points, end, lookbackMs, stepMs)
  }
}

function isValidPoint(point: TapePoint): boolean {
  return (
    Number.isFinite(point.t) &&
    Number.isFinite(point.mid) &&
    point.mid >= 0 &&
    point.mid <= 100 &&
    Number.isFinite(point.spread) &&
    point.spread >= 0
  )
}

function lowerBound(points: readonly TapePoint[], t: number): number {
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (points[middle]!.t < t) low = middle + 1
    else high = middle
  }
  return low
}

function upperBound(points: readonly TapePoint[], t: number): number {
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (points[middle]!.t <= t) low = middle + 1
    else high = middle
  }
  return low
}
