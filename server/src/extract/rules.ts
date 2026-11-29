import type { CandidateMarket, Direction } from '@pricedin/shared'
import { normalizeQuote } from './grounding.js'
import type { Extraction, Extractor } from './types.js'

const NEGATED_EVENT =
  /\b(?:not|never|no longer|isn't|aren't|wasn't|weren't|won't|wouldn't|cannot|can't)\b[^.!?]{0,35}\b(?:cut|lower|ease|hike|raise|rise|rally|fall|drop|win|lead|score|approve|pass)\b/i
const OLD_NEWS =
  /\b(?:last (?:week|month|year)|yesterday|previously|already (?:announced|reported|known)|as (?:we|i) (?:said|announced)|restating)\b/i

interface DirectionRule {
  direction: Direction
  pattern: RegExp
}

const DIRECTION_RULES: readonly DirectionRule[] = [
  { direction: 'up', pattern: /\b(?:cut|cuts|cutting)\b|\b(?:lower|lowers|eas(?:e|es|ing)|reduce[sd]?)\b.*\b(?:rate|rates)\b/i },
  { direction: 'down', pattern: /\b(?:hike|hikes|hiking)\b|\b(?:raise[sd]?|higher)\b.*\b(?:rate|rates)\b/i },
  { direction: 'up', pattern: /\b(?:rise[sd]?|rally|rallies|surge[sd]?|gain[sd]?|above|exceed[sd]?)\b/i },
  { direction: 'down', pattern: /\b(?:fall[sd]?|drop[sd]?|decline[sd]?|below|lose[sd]?)\b/i },
  { direction: 'up', pattern: /\b(?:win[sd]?|lead[sd]?|score[sd]?|beat[sd]?)\b/i },
  { direction: 'down', pattern: /\b(?:lose[sd]?|trail[sd]?|concede[sd]?)\b/i },
  { direction: 'up', pattern: /\b(?:approve[sd]?|pass(?:es|ed)?|sign(?:s|ed)?)\b/i },
  { direction: 'down', pattern: /\b(?:reject(?:s|ed)?|block(?:s|ed)?|veto(?:es|ed)?)\b/i },
]

export class RulesExtractor implements Extractor {
  async extract(windowText: string, candidates: CandidateMarket[]): Promise<Extraction[]> {
    const sentences = splitSentences(windowText)
    const extractions: Extraction[] = []

    for (const candidate of candidates) {
      const keywordGroups = candidateKeywordGroups(candidate)
      for (const sentence of sentences) {
        if (NEGATED_EVENT.test(sentence) || OLD_NEWS.test(sentence)) continue
        const normalizedSentence = normalizeQuote(sentence)
        if (!keywordGroups.some((group) => group.some((keyword) => normalizedSentence.includes(keyword)))) {
          continue
        }
        const direction = directionFor(sentence, candidate.question)
        if (!direction) continue
        extractions.push({
          quote: sentence,
          event: summarize(sentence, candidate.question),
          marketId: candidate.marketId,
          expectedDirection: direction,
          materiality: 0.75,
          impact: direction === 'up' ? 1 : -1,
          relation: 'direct',
          reason: 'Direct keyword match',
        })
        break
      }
    }
    return extractions
  }
}

export function candidateKeywordGroups(candidate: CandidateMarket): string[][] {
  const explicit = candidate.keywords
    .map((keyword) => normalizeQuote(keyword))
    .filter((keyword) => keyword.length >= 3)
    .map((keyword) => [keyword])
  if (explicit.length > 0) return explicit
  const inferred = normalizeQuote(candidate.question)
    .split(' ')
    .filter((word) => word.length >= 4 && !QUESTION_STOP_WORDS.has(word))
  return inferred.map((word) => [word])
}

function directionFor(sentence: string, question: string): Direction | undefined {
  const matchingRule = DIRECTION_RULES.find((rule) => rule.pattern.test(sentence))
  if (!matchingRule) return undefined

  const normalizedQuestion = normalizeQuote(question)
  if (/\b(?:not|no)\b/.test(normalizedQuestion)) {
    return matchingRule.direction === 'up' ? 'down' : 'up'
  }
  return matchingRule.direction
}

function splitSentences(windowText: string): string[] {
  return windowText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
}

function summarize(sentence: string, question: string): string {
  const withoutPunctuation = sentence.replace(/[.!?]+$/, '')
  return (withoutPunctuation.length <= 80 ? withoutPunctuation : question).slice(0, 80)
}

const QUESTION_STOP_WORDS = new Set([
  'will',
  'what',
  'when',
  'where',
  'this',
  'that',
  'with',
  'before',
  'after',
])
