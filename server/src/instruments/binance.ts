import { z } from 'zod'
import type { InstrumentPoint } from './types.js'

const NumericString = z.string().refine((value) => Number.isFinite(Number(value)), 'Expected numeric string')
const BinanceKline = z.tuple([
  z.number().int().nonnegative(),
  NumericString,
  NumericString,
  NumericString,
  NumericString,
  NumericString,
  z.number().int().nonnegative(),
  NumericString,
  z.number().int().nonnegative(),
  NumericString,
  NumericString,
  z.string(),
])

export type BinanceKline = z.infer<typeof BinanceKline>

export function parseBinanceKlines(value: unknown): InstrumentPoint[] {
  return z.array(BinanceKline).parse(value).map((kline) => ({
    t: kline[6],
    price: Number(kline[4]),
  }))
}
