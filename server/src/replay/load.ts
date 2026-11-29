import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CandidateMarket, TapePoint } from '@pricedin/shared'
import { z } from 'zod'
import { parseBinanceKlines } from '../instruments/binance.js'
import type { InstrumentPoint } from '../instruments/types.js'

const DEFAULT_REPLAY_DIR = fileURLToPath(new URL('../../../replay', import.meta.url))

const ClipSegmentSchema = z
  .object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    text: z.string().min(1),
  })
  .refine((segment) => segment.endMs > segment.startMs, 'endMs must be after startMs')

const SourceSchema = z.object({ label: z.string().min(1), url: z.string().url() })

// Keep this shape aligned with shared/protocol.ts; shared and server use different Zod majors.
const MarketResolutionSchema = z.object({
  decidedBy: z.string().max(40),
  rule: z.string().max(200),
  status: z.enum(['open', 'proposed', 'disputed', 'resolved']),
  url: z.string().url().optional(),
})

const CandidateSchema: z.ZodType<CandidateMarket> = z.object({
  marketId: z.string().min(1),
  question: z.string().min(1),
  yesTokenId: z.string().min(1),
  noTokenId: z.string().min(1).optional(),
  rules: z.string().default(''),
  keywords: z.array(z.string()).default([]),
  resolution: MarketResolutionSchema.optional(),
})

const ReplayMarketSchema = CandidateSchema.and(
  z.object({
    directionHints: z
      .array(
        z.object({
          keyword: z.string().min(1),
          direction: z.enum(['up', 'down']),
        }),
      )
      .min(1),
  }),
)

const MetaSchema = z.object({
  clipId: z.string().min(1),
  label: z.string().min(1),
  sources: z.array(SourceSchema).min(1),
  eventStartIso: z.string().datetime({ offset: true }),
  markets: z.array(ReplayMarketSchema).min(1),
  tapeResolution: z.string().min(1),
  notes: z.string().min(1),
})

const TapePointSchema = z.object({
  t: z.number().int().positive(),
  mid: z.number().min(0).max(100),
  spread: z.number().nonnegative(),
})

const TapeSchema = z.object({
  markets: z
    .array(
      z.object({
        tokenId: z.string().min(1),
        points: z.array(TapePointSchema).min(1),
      }),
    )
    .min(1),
})

const RelatedFileSchema = z.object({
  instruments: z.array(z.object({
    venue: z.literal('binance'),
    symbol: z.string().min(1),
    sourceSymbol: z.string().min(1),
    label: z.string().min(1).max(20),
    klines: z.unknown(),
  })).max(2),
})

export type ReplaySegment = z.infer<typeof ClipSegmentSchema>
export type ReplayMeta = z.infer<typeof MetaSchema>
export type ReplayMarket = z.infer<typeof ReplayMarketSchema>

export interface ReplayData {
  meta: ReplayMeta
  segments: ReplaySegment[]
  tapes: ReadonlyMap<string, readonly TapePoint[]>
  related: readonly ReplayRelatedInstrument[]
}

export interface ReplayRelatedInstrument {
  venue: 'binance'
  symbol: string
  sourceSymbol: string
  label: string
  points: readonly InstrumentPoint[]
}

export async function loadReplay(clipId: string, replayDir = DEFAULT_REPLAY_DIR): Promise<ReplayData> {
  const directory = clipDirectory(replayDir, clipId)
  const [rawMeta, rawClip, rawTape, rawRelated] = await Promise.all([
    readFile(resolve(directory, 'meta.json'), 'utf8'),
    readFile(resolve(directory, 'clip.json'), 'utf8'),
    readFile(resolve(directory, 'tape.json'), 'utf8'),
    readFile(resolve(directory, 'related.json'), 'utf8'),
  ])

  const meta = MetaSchema.parse(parseJson(rawMeta, 'meta.json'))
  if (meta.clipId !== clipId) {
    throw new Error(`Replay metadata clipId ${meta.clipId} does not match ${clipId}`)
  }

  const segments = z.array(ClipSegmentSchema).min(1).parse(parseJson(rawClip, 'clip.json'))
  assertOrdered(segments)

  const tape = TapeSchema.parse(parseJson(rawTape, 'tape.json'))
  const tapes = new Map<string, readonly TapePoint[]>()
  for (const marketTape of tape.markets) {
    if (tapes.has(marketTape.tokenId)) throw new Error(`Duplicate replay tape for ${marketTape.tokenId}`)
    const points = [...marketTape.points].sort((left, right) => left.t - right.t)
    tapes.set(marketTape.tokenId, points)
  }
  for (const market of meta.markets) {
    if (!tapes.has(market.yesTokenId)) throw new Error(`Replay tape is missing ${market.yesTokenId}`)
  }

  const relatedFile = RelatedFileSchema.parse(parseJson(rawRelated, 'related.json'))
  const related = relatedFile.instruments.map((instrument) => ({
    ...instrument,
    points: parseBinanceKlines(instrument.klines),
  }))

  return { meta, segments, tapes, related }
}

export function replaySpeedFromEnv(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 1
  const speed = Number(value)
  if (!Number.isFinite(speed) || speed <= 0 || speed > 120) {
    throw new Error('REPLAY_SPEED must be a number greater than 0 and at most 120')
  }
  return speed
}

function clipDirectory(root: string, clipId: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(clipId)) throw new Error(`Invalid replay clipId: ${clipId}`)
  const resolvedRoot = resolve(root)
  const directory = resolve(resolvedRoot, clipId)
  if (!directory.startsWith(`${resolvedRoot}${sep}`)) throw new Error(`Replay clip escapes root: ${clipId}`)
  return directory
}

function parseJson(raw: string, filename: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch (error) {
    throw new Error(`Invalid replay ${filename}`, { cause: error })
  }
}

function assertOrdered(segments: readonly ReplaySegment[]): void {
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index]!.startMs < segments[index - 1]!.startMs) {
      throw new Error('Replay transcript segments must be ordered by startMs')
    }
  }
}
