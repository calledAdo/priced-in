import type { AiClient } from '../ai/index.js'
import type { InstrumentUniverse } from '../instruments/types.js'
import { LlmExtractor } from './claude.js'
import { GroundingExtractor } from './grounding.js'
import { RulesExtractor } from './rules.js'
import type { Extractor } from './types.js'

export interface ExtractorSelection {
  aiClient?: AiClient
  aiTimeoutMs?: number
  demo: boolean
  report?: (message: string, error?: unknown) => void
  universe?: InstrumentUniverse
}

export function selectExtractor(options: ExtractorSelection): Extractor {
  const delegate =
    options.aiClient && !options.demo
      ? new LlmExtractor(options.aiClient, {
          timeoutMs: options.aiTimeoutMs,
          report: options.report,
          universe: options.universe,
        })
      : new RulesExtractor()
  return new GroundingExtractor(delegate)
}
