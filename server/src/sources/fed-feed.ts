import type { ClaimSource } from '@pricedin/shared'
import { z } from 'zod'
import { normalizeQuote } from '../extract/grounding.js'
import { KeyedTimedCache } from './cache.js'
import { easternTime } from './time.js'
import type { ClaimConfirmer, ClaimContext, SourceHttpClient } from './types.js'

export const FED_PRESS_FEED_URL = 'https://www.federalreserve.gov/feeds/press_monetary.xml'
export const FED_SPEECHES_FEED_URL = 'https://www.federalreserve.gov/feeds/speeches.xml'
const PAGE_CACHE_MS = 12 * 60 * 60_000
const BEFORE_MS = 3 * 60 * 60_000
const AFTER_MS = 6 * 60 * 60_000

const FeedItemSchema = z.object({
  title: z.string().min(1),
  link: z.string().url(),
  publishedAt: z.number().int(),
})
export type FedFeedItem = z.infer<typeof FeedItemSchema>

const POLICY_PHRASES = [
  'target range',
  'federal funds rate',
  'basis points',
  'price stability',
  'maximum employment',
  'ample reserves',
  'balance sheet',
  'inflation',
] as const

export class FedFeedConfirmer implements ClaimConfirmer {
  readonly name = 'fed-feed'
  readonly #pageCache: KeyedTimedCache<string>

  constructor(
    private readonly http: SourceHttpClient,
    private readonly now: () => number = Date.now,
  ) {
    this.#pageCache = new KeyedTimedCache(PAGE_CACHE_MS, now)
  }

  async confirm(context: ClaimContext): Promise<ClaimSource | undefined> {
    const feeds = await Promise.all([
      this.http.text(FED_PRESS_FEED_URL),
      this.http.text(FED_SPEECHES_FEED_URL),
    ])
    const items = feeds.flatMap(parseFedRss).filter((item) =>
      item.publishedAt >= context.saidAt - BEFORE_MS && item.publishedAt <= context.saidAt + AFTER_MS,
    )
    for (const item of items.sort((left, right) => Math.abs(left.publishedAt - context.saidAt) - Math.abs(right.publishedAt - context.saidAt))) {
      const page = await this.#page(item.link)
      const match = matchOfficialText(context.quote, page, /statement/i.test(item.title))
      if (!match) continue
      // Only the claim's own words appearing in the official text earn OFFICIAL. Overlapping policy
      // terms ("target range", "25 basis points") also fit a rumour that gets the direction wrong,
      // so that only says an official statement is out: ATTRIBUTED, with the wording not matched.
      return match.exact
        ? {
            tier: 'OFFICIAL',
            kind: 'fed_feed',
            label: `federalreserve.gov ${easternTime(item.publishedAt)}`,
            url: item.link,
            detail: truncate(match.sentence, 140),
            checkedAt: this.now(),
          }
        : {
            tier: 'ATTRIBUTED',
            kind: 'fed_feed',
            label: `Fed statement out ${easternTime(item.publishedAt)}`,
            url: item.link,
            detail: truncate(`wording not matched; official text: ${match.sentence}`, 140),
            checkedAt: this.now(),
          }
    }
    return undefined
  }

  async #page(url: string): Promise<string> {
    const cached = this.#pageCache.get(url)
    if (cached) return cached
    return this.#pageCache.set(url, await this.http.text(url))
  }
}

export function parseFedRss(xmlValue: unknown): FedFeedItem[] {
  const xml = z.string().min(1).parse(xmlValue)
  const items: FedFeedItem[] = []
  for (const itemMatch of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const item = itemMatch[1]!
    const title = tagValue(item, 'title')
    const link = tagValue(item, 'link')
    const pubDate = tagValue(item, 'pubDate')
    const publishedAt = Date.parse(pubDate)
    const parsed = FeedItemSchema.safeParse({ title, link, publishedAt })
    if (parsed.success) items.push(parsed.data)
  }
  return items
}

export interface OfficialTextMatch {
  sentence: string
  /** True when the claim's normalised words appear verbatim in the official text. */
  exact: boolean
}

export function matchOfficialText(quote: string, pageHtml: string, statement: boolean): OfficialTextMatch | undefined {
  const sentences = htmlSentences(pageHtml)
  const normalizedQuote = normalizeQuote(quote)
  if (!normalizedQuote) return undefined
  const exact = sentences.find((sentence) => normalizeQuote(sentence).includes(normalizedQuote))
  if (exact) return { sentence: exact, exact: true }
  const normalizedPage = normalizeQuote(sentences.join(' '))
  if (normalizedPage.includes(normalizedQuote)) {
    const closest = closestSentence(normalizedQuote, sentences)
    return closest ? { sentence: closest, exact: true } : undefined
  }
  if (!statement) return undefined

  const quoteTerms = policyTerms(normalizedQuote)
  if (quoteTerms.size < 2) return undefined
  const pageTerms = policyTerms(normalizeQuote(sentences.join(' ')))
  if ([...quoteTerms].filter((term) => pageTerms.has(term)).length < 2) return undefined
  const sentence =
    sentences.find((candidate) => {
      const sentenceTerms = policyTerms(normalizeQuote(candidate))
      return [...quoteTerms].some((term) => sentenceTerms.has(term))
    }) ?? sentences[0]
  return sentence ? { sentence, exact: false } : undefined
}

function closestSentence(normalizedQuote: string, sentences: readonly string[]): string | undefined {
  const quoteWords = new Set(normalizedQuote.split(' '))
  return [...sentences].sort((left, right) => overlap(right) - overlap(left))[0]

  function overlap(sentence: string): number {
    return normalizeQuote(sentence).split(' ').filter((word) => quoteWords.has(word)).length
  }
}

function policyTerms(normalized: string): Set<string> {
  const terms = new Set<string>(POLICY_PHRASES.filter((term) => normalized.includes(term)))
  for (const match of normalized.matchAll(/\b\d+(?:\s*-\s*\d+\/\d+|(?:\.\d+)?)\s*(?:percent|%)?\b/g)) {
    terms.add(match[0].replace(/\s+/g, ''))
  }
  return terms
}

function htmlSentences(html: string): string[] {
  const text = decodeEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' '),
  ).trim()
  return text.split(/(?<=[.!?])\s+(?=[A-Z])/).map((sentence) => sentence.trim()).filter(Boolean)
}

function tagValue(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(xml)
  return decodeEntities((match?.[1] ?? '').replace(/^<!\[CDATA\[|\]\]>$/g, '').trim())
}

function decodeEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"', ndash: '-', mdash: '-',
  }
  return value
    .replace(/&#(x?[0-9a-f]+);/gi, (_whole, code: string) =>
      String.fromCodePoint(code.toLowerCase().startsWith('x') ? Number.parseInt(code.slice(1), 16) : Number(code)),
    )
    .replace(/&([a-z]+);/gi, (whole, name: string) => named[name.toLowerCase()] ?? whole)
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 3).trimEnd()}...`
}
