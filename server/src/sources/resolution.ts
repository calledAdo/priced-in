import type { MarketResolution, ResolutionStatus } from '@pricedin/shared'

const GAMMA_MARKET_URL = 'https://gamma-api.polymarket.com/markets'
const POLYMARKET_MARKET_URL = 'https://polymarket.com/market'
const MAX_RULE_LENGTH = 200

export interface GammaResolutionMarket {
  id?: unknown
  slug?: unknown
  description?: unknown
  resolutionSource?: unknown
  umaResolutionStatus?: unknown
  closed?: unknown
}

interface DeciderPattern {
  pattern: RegExp
  decidedBy: string
}

const DECIDER_PATTERNS: readonly DeciderPattern[] = [
  {
    pattern: /officially attributes?/i,
    decidedBy: 'official U.S. govt attribution',
  },
  {
    // Rate-decision rules always name the FOMC or the federal funds range; a bare "Fed" (e.g. a
    // market about the Fed Chair's job) must not claim the FOMC decides it.
    pattern: /\b(?:fomc|federal open market committee|federal funds)\b/i,
    decidedBy: 'FOMC decision (federalreserve.gov)',
  },
  {
    pattern: /\bchainlink\b/i,
    decidedBy: 'Chainlink price feed',
  },
  {
    pattern: /\b(?:official results?|certif(?:ied|ication)|official information)\b/i,
    decidedBy: 'certified official results',
  },
]

const SOURCE_SENTENCE_PATTERNS: readonly RegExp[] = [
  /officially attributes?/i,
  /\b(?:primary )?resolution source\b/i,
  /\bchainlink\b|\bdata stream\b/i,
  /\bwill resolve according to\b/i,
  /\bresolve according to\b/i,
  /\baccording to\b/i,
  /\bas reported by\b/i,
  /\bofficial (?:results?|information|statements?|publications?)\b/i,
  /\bofficial\b/i,
]

/** Extracts display-safe resolution provenance from a Gamma market object. */
export function extractResolution(market: GammaResolutionMarket): MarketResolution | undefined {
  const id = stringValue(market.id)
  const slug = stringValue(market.slug)
  const description = stringValue(market.description)
  const resolutionSource = stringValue(market.resolutionSource)
  if (!id && !slug && !description && !resolutionSource) return undefined

  const context = [description, resolutionSource].filter(Boolean).join(' ')
  const rule = selectRule(description, resolutionSource)
  const url = resolutionUrl(id, slug)

  return {
    decidedBy: selectDecider(context, resolutionSource),
    rule: truncate(rule, MAX_RULE_LENGTH),
    status: mapResolutionStatus(market.umaResolutionStatus, market.closed === true),
    ...(url ? { url } : {}),
  }
}

export function mapResolutionStatus(status: unknown, closed: boolean): ResolutionStatus {
  if (typeof status === 'string') {
    switch (status.trim().toLocaleLowerCase('en-US')) {
      case 'proposed':
        return 'proposed'
      case 'disputed':
      case 'challenged':
        return 'disputed'
      case 'resolved':
        return 'resolved'
    }
  }
  return closed ? 'resolved' : 'open'
}

function selectRule(description: string, resolutionSource: string): string {
  const sentences = splitSentences(description)
  if (resolutionSource) {
    const sourceHost = urlHost(resolutionSource)
    const sourceSentence = sentences.find(
      (sentence) =>
        sentence.includes(resolutionSource) ||
        (sourceHost !== undefined && sentence.toLocaleLowerCase('en-US').includes(sourceHost)),
    )
    if (sourceSentence) return sourceSentence
  }

  for (const pattern of SOURCE_SENTENCE_PATTERNS) {
    const sentence = sentences.find((candidate) => pattern.test(candidate))
    if (sentence) return sentence
  }

  const outcomeRule = sentences.find((sentence) => /\b(?:market )?will resolve\b/i.test(sentence))
  if (outcomeRule) return outcomeRule
  if (resolutionSource) return `Resolution source: ${resolutionSource}.`
  return 'See the Polymarket market rules.'
}

function selectDecider(context: string, resolutionSource: string): string {
  for (const entry of DECIDER_PATTERNS) {
    if (entry.pattern.test(context)) return entry.decidedBy
  }
  return urlHost(resolutionSource) ?? 'market rules (see Polymarket)'
}

function splitSentences(value: string): string[] {
  return value
    .split(/\n+/)
    .flatMap((paragraph) => {
      const normalized = paragraph.replace(/\s+/g, ' ').trim()
      return normalized
        ? normalized.split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/)
        : []
    })
    .map((sentence) => sentence.trim())
    .filter(Boolean)
}

function resolutionUrl(id: string, slug: string): string | undefined {
  if (slug) return `${POLYMARKET_MARKET_URL}/${encodeURIComponent(slug)}`
  if (id) return `${GAMMA_MARKET_URL}/${encodeURIComponent(id)}`
  return undefined
}

function urlHost(value: string): string | undefined {
  if (!value) return undefined
  try {
    return new URL(value).hostname.replace(/^www\./, '')
  } catch {
    return undefined
  }
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value
  const prefix = value.slice(0, limit - 3)
  const wordBoundary = prefix.lastIndexOf(' ')
  return `${prefix.slice(0, wordBoundary > limit / 2 ? wordBoundary : prefix.length)}...`
}
