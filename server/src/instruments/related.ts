import type { Direction, Venue } from '@pricedin/shared'
import type { RelatedInstrument, RoutedAsset } from './types.js'

interface RelatedInput {
  question: string
  quote: string
  event: string
  expectedDirection: Direction
}

interface AssetAlias {
  symbol: string
  aliases: readonly string[]
}

const ASSETS: readonly AssetAlias[] = [
  { symbol: 'BTC', aliases: ['bitcoin', 'btc'] },
  { symbol: 'ETH', aliases: ['ethereum', 'ether', 'eth'] },
  { symbol: 'SOL', aliases: ['solana', 'sol'] },
  { symbol: 'XRP', aliases: ['ripple', 'xrp'] },
  { symbol: 'DOGE', aliases: ['dogecoin', 'doge'] },
  { symbol: 'BNB', aliases: ['binance coin', 'bnb'] },
  { symbol: 'AVAX', aliases: ['avalanche', 'avax'] },
  { symbol: 'LINK', aliases: ['chainlink', 'link'] },
  { symbol: 'ADA', aliases: ['cardano', 'ada'] },
  { symbol: 'LTC', aliases: ['litecoin', 'ltc'] },
]

const MACRO_PATTERN = /\b(fed(?:eral reserve)?|interest rates?|rate hikes?|rate cuts?|hike|cut|cpi|inflation|recession)\b/i
const NO_CHANGE_PATTERN = /\b(no change|unchanged|hold(?:ing)? (?:interest )?rates?|maintain(?:ing)? (?:the )?(?:target )?range)\b/i
const HAWKISH_OVERRIDE = /\b(fewer cuts?|cuts? (?:are |becomes? |became )?less(?: likely)?|not cut|no cuts?)\b/i
const DOVISH_OVERRIDE = /\b(more cuts?|cut more)\b/i
const HAWKISH_PATTERN = /\b(hike|raise|increase|higher|above|exceed|rise|recession)\b/i
const DOVISH_PATTERN = /\b(cut|lower|decrease|below|fall|rate reduction)\b/i
const BULLISH_ASSET_PATTERN = /\b(above|exceed|higher|rise|rises|rising|increase|gain|rally|all[- ]time high|etf approval|etf approved|approved|listing|listed|adopt|reserve)\b/i
const BEARISH_ASSET_PATTERN = /\b(below|lower|fall|falls|falling|drop|decline|crash|ban|banned|delist|delisted|reject|rejected|denied)\b/i

export function relatedInstruments(input: RelatedInput): RelatedInstrument[] {
  const question = normalize(input.question)
  const isMacro = MACRO_PATTERN.test(question)
  if (isMacro && NO_CHANGE_PATTERN.test(question)) return []

  const combined = normalize(`${input.question} ${input.quote}`)
  const named = ASSETS.filter(({ aliases }) => aliases.some((alias) => containsAlias(combined, alias)))
  if (named.length > 0) {
    const directionText = normalize(`${input.question} ${input.event} ${input.quote}`)
    const polarity = outcomePolarity(directionText, BULLISH_ASSET_PATTERN, BEARISH_ASSET_PATTERN)
    if (polarity === undefined) return []
    const expected = applyExpectedDirection(
      polarity === 'positive' ? 'up' : 'down',
      input.expectedDirection,
    )
    return named.slice(0, 2).map(({ symbol }) =>
      instrument('hyperliquid', symbol, `${symbol}-PERP`, 'should_move', expected),
    )
  }

  if (!isMacro) return []
  const macroDirection = macroPolarity(question)
  if (macroDirection === undefined) return []
  const btcDirection = applyExpectedDirection(
    macroDirection === 'positive' ? 'down' : 'up',
    input.expectedDirection,
  )
  return [instrument('hyperliquid', 'BTC', 'BTC-PERP', 'related', btcDirection)]
}

export function heuristicRoutedAssets(
  text: string,
  universe: ReadonlySet<string>,
): RoutedAsset[] {
  const normalized = normalize(text)
  const direction = directAssetDirection(normalized)
  const named = new Set<string>()
  for (const symbol of universe) {
    if (containsAlias(normalized, symbol)) named.add(symbol)
  }
  for (const { symbol, aliases } of ASSETS) {
    if (aliases.some((alias) => containsAlias(normalized, alias))) named.add(symbol)
  }
  const validNamed = [...named].filter((symbol) => universe.has(symbol)).slice(0, 2)
  if (direction && validNamed.length > 0) {
    return validNamed.map((symbol) => ({ symbol, direction }))
  }
  if (validNamed.length > 0 || !universe.has('BTC') || !MACRO_PATTERN.test(normalized)) return []
  const macro = macroPolarity(normalized)
  if (!macro) return []
  return [{ symbol: 'BTC', direction: macro === 'positive' ? 'down' : 'up' }]
}

function directAssetDirection(text: string): Direction | undefined {
  const polarity = outcomePolarity(text, BULLISH_ASSET_PATTERN, BEARISH_ASSET_PATTERN)
  return polarity === 'positive' ? 'up' : polarity === 'negative' ? 'down' : undefined
}

function macroPolarity(text: string): 'positive' | 'negative' | undefined {
  if (HAWKISH_OVERRIDE.test(text)) return 'positive'
  if (DOVISH_OVERRIDE.test(text)) return 'negative'
  return outcomePolarity(text, HAWKISH_PATTERN, DOVISH_PATTERN)
}

function instrument(
  venue: Venue,
  symbol: string,
  label: string,
  link: RelatedInstrument['link'],
  expectedDirection: Direction,
): RelatedInstrument {
  return { venue, symbol, label, link, expectedDirection }
}

function outcomePolarity(
  text: string,
  positive: RegExp,
  negative: RegExp,
): 'positive' | 'negative' | undefined {
  const hasPositive = positive.test(text)
  const hasNegative = negative.test(text)
  if (hasPositive === hasNegative) return undefined
  return hasPositive ? 'positive' : 'negative'
}

function applyExpectedDirection(outcomeDirection: Direction, expectedDirection: Direction): Direction {
  if (expectedDirection === 'up') return outcomeDirection
  return outcomeDirection === 'up' ? 'down' : 'up'
}

function containsAlias(text: string, alias: string): boolean {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text)
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ').trim()
}
