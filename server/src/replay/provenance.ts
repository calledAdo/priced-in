import type { ClaimSource } from '@pricedin/shared'
import { normalizeQuote } from '../extract/grounding.js'
import type { ReplayMeta, ReplaySegment } from './load.js'

export function replayClaimSource(
  meta: ReplayMeta,
  segments: readonly ReplaySegment[],
  quote: string,
  checkedAt: number,
): ClaimSource | undefined {
  const normalizedQuote = normalizeQuote(quote)
  const transcript = normalizeQuote(segments.map((segment) => segment.text).join(' '))
  if (!normalizedQuote || !transcript.includes(normalizedQuote)) return undefined
  const source = meta.sources.find(({ label, url }) => {
    const parsed = new URL(url)
    return /transcript/i.test(label) && /(^|\.)federalreserve\.gov$/i.test(parsed.hostname) && parsed.pathname.toLowerCase().endsWith('.pdf')
  })
  if (!source) return undefined
  return {
    tier: 'OFFICIAL',
    kind: 'fed_transcript',
    label: 'federalreserve.gov transcript',
    url: source.url,
    checkedAt,
  }
}
