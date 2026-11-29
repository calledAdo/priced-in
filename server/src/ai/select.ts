import { AnthropicJsonClient } from './anthropic.js'
import { OpenAiCompatibleClient } from './openai.js'
import type { AiClient } from './types.js'

export interface AiSelectionConfig {
  DEMO: boolean
  AI_BASE_URL?: string
  AI_API_KEY?: string
  AI_MODEL?: string
  AI_REASONING_EFFORT?: 'low' | 'medium' | 'high' | 'default'
  ANTHROPIC_API_KEY: string
  CLAUDE_MODEL: string
}

export function selectAiClient(config: AiSelectionConfig): AiClient | undefined {
  if (config.DEMO) return undefined
  if (config.AI_BASE_URL && config.AI_API_KEY) {
    if (!config.AI_MODEL) throw new Error('AI_MODEL is required when AI_BASE_URL is set')
    return new OpenAiCompatibleClient(config.AI_BASE_URL, config.AI_API_KEY, config.AI_MODEL, {
      ...(config.AI_REASONING_EFFORT && config.AI_REASONING_EFFORT !== 'default'
        ? { reasoningEffort: config.AI_REASONING_EFFORT }
        : {}),
    })
  }
  if (config.ANTHROPIC_API_KEY) {
    return new AnthropicJsonClient(config.ANTHROPIC_API_KEY, config.CLAUDE_MODEL)
  }
  return undefined
}
