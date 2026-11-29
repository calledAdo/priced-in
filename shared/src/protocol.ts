// Wire protocol between the G2 app and the server. Supervisor-owned.
// JSON text frames carry these messages; binary frames carry raw PCM (16 kHz s16le mono).
import { z } from 'zod'

export const Verdict = z.enum(['UNPRICED', 'PARTLY', 'PRICED_IN', 'AGAINST', 'ILLIQUID'])
export type Verdict = z.infer<typeof Verdict>

export const Direction = z.enum(['up', 'down'])
export type Direction = z.infer<typeof Direction>

/** share = post this card to the paired Telegram chat with an AI-drafted one-liner. */
export const CallAction = z.enum(['paper_yes', 'paper_no', 'log', 'dismiss', 'share'])
export type CallAction = z.infer<typeof CallAction>

/** A Polymarket binary market that the session may match against (the closed candidate set). */
export const CandidateMarket = z.object({
  marketId: z.string(),
  question: z.string(),
  yesTokenId: z.string(),
  noTokenId: z.string().optional(),
  rules: z.string().default(''),
  /** Optional hints used by the rule-based extractor and the LLM prompt. */
  keywords: z.array(z.string()).default([]),
  /** How the market itself says it will be decided (from its own rules). Absent when unknown. */
  resolution: z.lazy(() => MarketResolution).optional(),
})
export type CandidateMarket = z.infer<typeof CandidateMarket>

export const VerdictSnapshot = z.object({
  verdict: Verdict,
  /** YES mid in points (0–100) at the quote time (after delay correction). */
  priceAtQuote: z.number(),
  priceNow: z.number(),
  movePts: z.number(),
  noisePts: z.number(),
  z: z.number(),
  spreadPts: z.number(),
  /** True once the 60 s window has ended and the verdict is frozen. */
  final: z.boolean(),
})
export type VerdictSnapshot = z.infer<typeof VerdictSnapshot>

/** A non-Polymarket instrument that should react to the same claim (cross-venue check). */
export const Venue = z.enum(['hyperliquid', 'binance'])
export type Venue = z.infer<typeof Venue>

export const CrossVenueRelation = z.enum(['CONFIRMS', 'LAGS', 'LEADS', 'DIVERGES', 'QUIET'])
export type CrossVenueRelation = z.infer<typeof CrossVenueRelation>

export const RelatedVerdict = z.object({
  venue: Venue,
  /** Venue symbol, e.g. "BTC". */
  symbol: z.string(),
  /** ≤ 20 chars for the lens, e.g. "BTC-PERP". */
  label: z.string(),
  /** 'should_move' = the claim is directly about this instrument; 'related' = a looser macro link. */
  link: z.enum(['should_move', 'related']),
  expectedDirection: Direction,
  /** Raw venue price now (e.g. USD mid), for display only. */
  priceNow: z.number(),
  /** Verdict math runs on log-price in basis points, so movePts/noisePts are bps here. */
  snapshot: VerdictSnapshot,
  relation: CrossVenueRelation,
  /** AI-estimated signed impact of the claim on this asset, -1..1 (V4). Absent on older calls. */
  impact: z.number().min(-1).max(1).optional(),
})
export type RelatedVerdict = z.infer<typeof RelatedVerdict>

// ---------- impact map (V4) ----------

/**
 * How strongly the claim bears on a market, as estimated by the AI: +1/-1 = the claim decides it
 * (direct), smaller = a knock-on effect. Sign = direction of YES. Ranked by |impact|.
 * These are estimates, not measured correlations; follow-ups record whether each line moved.
 */
export const ImpactRelation = z.enum(['direct', 'second_order'])
export type ImpactRelation = z.infer<typeof ImpactRelation>

/** An additional prediction market on the card, beyond the primary `market`. */
export const ImpactLine = z.object({
  marketId: z.string(),
  question: z.string(),
  yesTokenId: z.string(),
  /** ≤ 28 chars for the lens, e.g. "Rate cut by March". */
  label: z.string().max(28),
  impact: z.number().min(-1).max(1),
  relation: ImpactRelation,
  /** ≤ 100 chars, shown on the phone/Telegram, not the lens. */
  reason: z.string().max(100),
  snapshot: VerdictSnapshot,
})
export type ImpactLine = z.infer<typeof ImpactLine>

// ---------- source provenance (V3) ----------

/**
 * How well-sourced the *claim* is. The price data is always read from the venue itself; this
 * describes the words. A tier is only ever raised by a fetched primary source or by Telegram's
 * own metadata, never by text inside the claim (see `raiseClaimSource`).
 */
export const SourceTier = z.enum(['UNCONFIRMED', 'ATTRIBUTED', 'OFFICIAL'])
export type SourceTier = z.infer<typeof SourceTier>

export const SourceKind = z.enum([
  'none',
  'fed_feed', // federalreserve.gov press-release / speeches RSS item
  'fed_transcript', // official federalreserve.gov press-conference transcript
  'fomc_calendar', // official FOMC calendar says the event is live now
  'sec_filing', // SEC EDGAR filing
  'bls_calendar', // BLS release schedule says this release just happened
  'telegram_official', // forward from an allowlisted official channel
  'telegram_channel', // forward whose origin is a channel post
  'telegram_chat', // forward whose origin is a group / anonymous admin
  'telegram_user', // forward whose origin is a named user
  'telegram_hidden', // forward whose origin user hid their identity
  'telegram_member', // posted directly by a group member
])
export type SourceKind = z.infer<typeof SourceKind>

export const ClaimSource = z.object({
  tier: SourceTier,
  kind: SourceKind,
  /** ≤ 32 chars, lens-safe, no tier mark (the renderer adds it), e.g. "federalreserve.gov 14:00". */
  label: z.string().max(32),
  /** Public link to the evidence (official document, t.me post). Never contains user data. */
  url: z.string().url().optional(),
  /** ≤ 140 chars of extra detail for Telegram / logs, e.g. the matched official sentence. */
  detail: z.string().max(140).optional(),
  /** Epoch ms when this source was checked. */
  checkedAt: z.number(),
})
export type ClaimSource = z.infer<typeof ClaimSource>

export const ResolutionStatus = z.enum(['open', 'proposed', 'disputed', 'resolved'])
export type ResolutionStatus = z.infer<typeof ResolutionStatus>

export const MarketResolution = z.object({
  /** ≤ 40 chars: who decides, from the market's own rules, e.g. "official U.S. government attribution". */
  decidedBy: z.string().max(40),
  /** ≤ 200 chars: the resolution sentence quoted from the rules. */
  rule: z.string().max(200),
  status: ResolutionStatus,
  /** Gamma market page / API URL the rule came from. */
  url: z.string().url().optional(),
})
export type MarketResolution = z.infer<typeof MarketResolution>

export const CallCard = z.object({
  callId: z.string(),
  sessionId: z.string(),
  saidAt: z.number(), // epoch ms
  quote: z.string(),
  event: z.string(), // ≤ 80 chars, model/rule summary
  expectedDirection: Direction,
  market: z.object({
    marketId: z.string(),
    question: z.string(),
    yesTokenId: z.string(),
    resolution: MarketResolution.optional(),
  }),
  windowEndsAt: z.number(),
  snapshot: VerdictSnapshot,
  /** Cross-venue checks (0–2). Absent when no related instrument applies. */
  related: z.array(RelatedVerdict).max(2).optional(),
  /** AI-estimated impact on the primary market, -1..1 (direct = ±1). Absent on older calls. */
  impact: z.number().min(-1).max(1).optional(),
  /** Further affected prediction markets, ranked by |impact| (0–4). */
  impacts: z.array(ImpactLine).max(4).optional(),
  /** Provenance of the claim. Absent = not checked yet (render as unconfirmed). */
  claimSource: ClaimSource.optional(),
})
export type CallCard = z.infer<typeof CallCard>

export const Preset = z.object({ presetId: z.string(), label: z.string(), mode: z.enum(['live', 'replay']) })
export type Preset = z.infer<typeof Preset>

// ---------- client → server ----------
export const ClientMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), deviceToken: z.string().min(8), appVersion: z.string() }),
  z.object({
    type: z.literal('session.start'),
    /** Either a preset (replay clip or curated live topic) or a free-text topic for live mode. */
    presetId: z.string().optional(),
    topic: z.string().max(120).optional(),
    mode: z.enum(['live', 'replay']),
    broadcastDelayMs: z.number().int().min(0).max(60_000).default(0),
  }),
  z.object({ type: z.literal('session.stop') }),
  z.object({ type: z.literal('topic.audio.begin') }), // push-to-talk for the topic on the setup screen
  z.object({ type: z.literal('topic.audio.end') }),
  z.object({
    type: z.literal('call.act'),
    callId: z.string(),
    action: CallAction,
    idempotencyKey: z.string().min(8),
    /** Second, deliberate confirm for a trade the server answered with status 'needs_confirm'. */
    confirmed: z.boolean().optional(),
  }),
  z.object({ type: z.literal('market.mute'), marketId: z.string() }),
  z.object({ type: z.literal('ping'), t: z.number() }),
])
export type ClientMsg = z.infer<typeof ClientMsg>

// ---------- server → client ----------
export const ServerMsg = z.discriminatedUnion('type', [
  z.object({ type: z.literal('welcome'), paired: z.boolean(), demo: z.boolean(), presets: z.array(Preset) }),
  z.object({
    type: z.literal('session.state'),
    sessionId: z.string().nullable(),
    status: z.enum(['idle', 'preparing', 'listening', 'stopped', 'error']),
    topic: z.string().nullable(),
    candidateCount: z.number().int(),
    detail: z.string().optional(),
  }),
  z.object({ type: z.literal('topic.heard'), text: z.string() }),
  z.object({ type: z.literal('transcript'), text: z.string(), isFinal: z.boolean() }),
  z.object({ type: z.literal('call.new'), call: CallCard }),
  z.object({
    type: z.literal('call.update'),
    callId: z.string(),
    snapshot: VerdictSnapshot,
    related: z.array(RelatedVerdict).max(2).optional(),
    impacts: z.array(ImpactLine).max(4).optional(),
  }),
  /** The claim's source was upgraded after the card was sent (e.g. the official statement appeared). */
  z.object({ type: z.literal('call.source'), callId: z.string(), claimSource: ClaimSource }),
  z.object({
    type: z.literal('call.receipt'),
    callId: z.string(),
    idempotencyKey: z.string(),
    /** needs_confirm: the trade policy wants a second deliberate hold (e.g. the claim is unconfirmed). */
    status: z.enum(['ok', 'duplicate', 'rejected', 'needs_confirm']),
    /** ≤ 60 chars, shown in the card footer, e.g. "paper YES $20 @ 41.0" */
    detail: z.string(),
  }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('pong'), t: z.number() }),
])
export type ServerMsg = z.infer<typeof ServerMsg>

export const AUDIO = { sampleRate: 16_000, channels: 1, bytesPerSample: 2 } as const
export const CALL_WINDOW_MS = 60_000
export const PAPER_STAKE_USD = 20
