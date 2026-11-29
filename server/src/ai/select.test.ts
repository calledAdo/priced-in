import { describe, expect, it } from 'vitest'
import { AnthropicJsonClient } from './anthropic.js'
import { OpenAiCompatibleClient } from './openai.js'
import { selectAiClient } from './select.js'

const base = {
  DEMO: false,
  AI_BASE_URL: '',
  AI_API_KEY: '',
  AI_MODEL: '',
  ANTHROPIC_API_KEY: '',
  CLAUDE_MODEL: 'claude-test',
}

describe('selectAiClient', () => {
  it('prefers a configured gateway over Anthropic', () => {
    expect(selectAiClient({
      ...base,
      AI_BASE_URL: 'https://gateway.example/v1',
      AI_API_KEY: 'gateway-key',
      AI_MODEL: 'gateway-model',
      ANTHROPIC_API_KEY: 'anthropic-key',
    })).toBeInstanceOf(OpenAiCompatibleClient)
  })

  it('uses Anthropic second and no client last', () => {
    expect(selectAiClient({ ...base, ANTHROPIC_API_KEY: 'anthropic-key' }))
      .toBeInstanceOf(AnthropicJsonClient)
    expect(selectAiClient(base)).toBeUndefined()
  })

  it('forces deterministic mode in DEMO', () => {
    expect(selectAiClient({
      ...base,
      DEMO: true,
      AI_BASE_URL: 'https://gateway.example',
      AI_API_KEY: 'key',
      AI_MODEL: 'model',
      ANTHROPIC_API_KEY: 'anthropic-key',
    })).toBeUndefined()
  })
})
