import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { repairUserPrompt } from './json.js'
import type { AiClient, AiCompletionInput } from './types.js'

export class AnthropicJsonClient implements AiClient {
  readonly #client: Anthropic

  constructor(
    apiKey: string,
    private readonly model: string,
  ) {
    this.#client = new Anthropic({ apiKey, maxRetries: 0 })
  }

  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    let user = input.user
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await this.#client.messages.parse(
          {
            model: this.model,
            max_tokens: input.maxTokens,
            system: input.system,
            messages: [{ role: 'user', content: user }],
            output_config: {
              format: zodOutputFormat(input.schema),
              effort: 'low',
            },
          },
          { timeout: input.timeoutMs },
        )
        if (response.stop_reason === 'refusal') return null
        if (response.parsed_output !== null) return response.parsed_output
      } catch (error) {
        if (error instanceof Anthropic.APIError) throw error
        if (attempt === 1) return null
      }
      user = repairUserPrompt(input.user, 'The structured output was invalid.')
    }
    return null
  }
}
