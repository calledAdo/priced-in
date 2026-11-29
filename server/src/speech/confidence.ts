import type { TranscriptSegment } from './types.js'

export interface ConfidenceThresholds {
  mean: number
  criticalToken: number
}

export const DEFAULT_CONFIDENCE_THRESHOLDS: Readonly<ConfidenceThresholds> = Object.freeze({
  mean: 0.75,
  criticalToken: 0.5,
})

export interface QuoteConfidenceResult {
  accepted: boolean
  reason?: string
  mean?: number
}

interface Token {
  raw: string
  normalized: string
}

const SENTENCE_START_WORDS = new Set([
  'A', 'An', 'As', 'He', 'I', 'It', 'Our', 'She', 'That', 'The', 'These', 'They', 'This', 'Those',
  'We', 'You',
])

export function evaluateQuoteConfidence(
  quote: string,
  segments: readonly TranscriptSegment[],
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): QuoteConfidenceResult {
  validateThresholds(thresholds)
  const words = segments.flatMap((segment) => segment.words ?? [])
  if (words.length === 0) return { accepted: true }

  const quoteTokens = tokenize(quote)
  if (quoteTokens.length === 0) return { accepted: false, reason: 'empty quote' }
  // Split STT words with the same tokenizer as the quote ("3.5%" → "3", "5"), each piece keeping
  // its word's confidence, so numbers and contractions align.
  const pieces = words.flatMap((word) =>
    tokenize(word.text).map((token) => ({ normalized: token.normalized, text: word.text, confidence: word.confidence })),
  )
  const start = findTokenSequence(
    pieces.map((piece) => piece.normalized),
    quoteTokens.map((token) => token.normalized),
  )
  if (start < 0) {
    // Smart formatting can still differ from the transcript text ("twenty five" vs "25"). Don't
    // drop a call on an alignment miss; fall back to the window's overall confidence.
    const windowMean = words.reduce((sum, word) => sum + word.confidence, 0) / words.length
    return windowMean < thresholds.mean
      ? { accepted: false, mean: windowMean, reason: `unaligned quote; window confidence ${windowMean.toFixed(2)} < ${thresholds.mean}` }
      : { accepted: true, mean: windowMean, reason: 'quote not aligned; window confidence used' }
  }
  const covered = pieces.slice(start, start + quoteTokens.length)
  const mean = covered.reduce((sum, word) => sum + word.confidence, 0) / covered.length
  if (mean < thresholds.mean) {
    return { accepted: false, mean, reason: `mean word confidence ${mean.toFixed(2)} < ${thresholds.mean}` }
  }
  const weakCritical = covered.find((word, index) =>
    isCriticalToken(quoteTokens[index]!) && word.confidence < thresholds.criticalToken,
  )
  if (weakCritical) {
    return {
      accepted: false,
      mean,
      reason: `critical token "${weakCritical.text}" confidence ${weakCritical.confidence.toFixed(2)} < ${thresholds.criticalToken}`,
    }
  }
  return { accepted: true, mean }
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(/[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g)].map((match) => ({
    raw: match[0],
    normalized: normalizeToken(match[0]),
  }))
}

function normalizeToken(token: string): string {
  return token.toLocaleLowerCase('en-US').replaceAll('’', "'")
}

function findTokenSequence(words: readonly string[], quote: readonly string[]): number {
  for (let start = 0; start + quote.length <= words.length; start += 1) {
    if (quote.every((token, offset) => words[start + offset] === token)) return start
  }
  return -1
}

function isCriticalToken(token: Token): boolean {
  return (
    /\d/.test(token.raw) ||
    (/^[A-Z][A-Za-z0-9]*$/.test(token.raw) && !SENTENCE_START_WORDS.has(token.raw))
  )
}

function validateThresholds(thresholds: ConfidenceThresholds): void {
  if (
    !Number.isFinite(thresholds.mean) || thresholds.mean < 0 || thresholds.mean > 1 ||
    !Number.isFinite(thresholds.criticalToken) ||
    thresholds.criticalToken < 0 || thresholds.criticalToken > 1
  ) throw new RangeError('Confidence thresholds must be between 0 and 1')
}

