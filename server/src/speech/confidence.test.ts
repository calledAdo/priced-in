import { describe, expect, it } from 'vitest'
import { evaluateQuoteConfidence } from './confidence.js'
import type { TranscriptSegment } from './types.js'

const segment = (confidences?: number[]): TranscriptSegment => ({
  text: 'The Fed will cut 50 basis points.',
  isFinal: true,
  startMs: 0,
  endMs: 1_000,
  ...(confidences ? {
    words: ['the', 'fed', 'will', 'cut', '50', 'basis', 'points'].map((text, index) => ({
      text,
      start: index * 100,
      end: index * 100 + 99,
      confidence: confidences[index]!,
    })),
  } : {}),
})

describe('evaluateQuoteConfidence', () => {
  it('preserves fake and replay behavior when words are absent', () => {
    expect(evaluateQuoteConfidence('The Fed will cut 50 basis points.', [segment()])).toEqual({ accepted: true })
  })

  it('rejects a low mean and supports configurable thresholds', () => {
    const input = segment([0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7])
    expect(evaluateQuoteConfidence(input.text, [input]).accepted).toBe(false)
    expect(evaluateQuoteConfidence(input.text, [input], { mean: 0.65, criticalToken: 0.3 }).accepted).toBe(true)
  })

  it('rejects low-confidence numbers even when the mean is high', () => {
    const input = segment([0.99, 0.99, 0.99, 0.99, 0.2, 0.99, 0.99])
    expect(evaluateQuoteConfidence(input.text, [input])).toMatchObject({
      accepted: false,
      reason: expect.stringContaining('critical token "50"'),
    })
  })
})

describe('alignment', () => {
  const words = (pairs: [string, number][]): TranscriptSegment => ({
    text: '',
    isFinal: true,
    startMs: 0,
    endMs: 1_000,
    words: pairs.map(([text, confidence], index) => ({ text, start: index, end: index + 1, confidence })),
  })

  it('aligns decimals and percentages split by the tokenizer', () => {
    const input = words([['inflation', 0.95], ['at', 0.95], ['3.5%', 0.3]])
    const result = evaluateQuoteConfidence('inflation at 3.5%', [input])
    expect(result.accepted).toBe(false)
    expect(result.reason).not.toContain('unaligned')
  })

  it('falls back to window confidence instead of dropping an unaligned quote', () => {
    const input = words([['twenty', 0.95], ['five', 0.95], ['basis', 0.95], ['points', 0.95]])
    expect(evaluateQuoteConfidence('25 basis points', [input]).accepted).toBe(true)
    const weak = words([['twenty', 0.4], ['five', 0.4], ['basis', 0.4], ['points', 0.4]])
    expect(evaluateQuoteConfidence('25 basis points', [weak]).accepted).toBe(false)
  })
})
