import { z } from 'zod'
import { parseModelJson, repairUserPrompt } from './json.js'
import type { AiClient, AiCompletionInput } from './types.js'

const GatewayResponse = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string() }) })).min(1),
})
const BODY_EXCERPT_LENGTH = 240

export interface OpenAiCompatibleOptions {
  fetch?: typeof fetch
  /**
   * Sent as reasoning_effort when set. Live (Codex gateway, gpt-6-luna): 'low' cut a scored
   * extraction from 13.2 s to 8.3 s; 'minimal' is rejected with HTTP 400.
   */
  reasoningEffort?: 'low' | 'medium' | 'high'
}

export class OpenAiCompatibleClient implements AiClient {
  readonly #baseUrl: string
  readonly #fetch: typeof fetch
  readonly #reasoningEffort: OpenAiCompatibleOptions['reasoningEffort']

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
    options: OpenAiCompatibleOptions = {},
  ) {
    this.#baseUrl = baseUrl.replace(/\/+$/, '')
    this.#fetch = options.fetch ?? fetch
    this.#reasoningEffort = options.reasoningEffort
  }

  async completeJson<T>(input: AiCompletionInput<T>): Promise<T | null> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), input.timeoutMs)
    try {
      let user = input.user
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const content = await this.#complete(jsonSystemPrompt(input.system, input.schema), user, input.maxTokens, controller.signal)
        const parsed = parseModelJson(content, input.schema)
        if (parsed !== null) return parsed
        user = repairUserPrompt(input.user, content)
      }
      return null
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`AI gateway timed out after ${input.timeoutMs} ms`)
      }
      throw this.#safeError(error)
    } finally {
      clearTimeout(timeout)
    }
  }

  async #complete(
    system: string,
    user: string,
    maxTokens: number,
    signal: AbortSignal,
  ): Promise<string> {
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: maxTokens,
      ...(this.#reasoningEffort ? { reasoning_effort: this.#reasoningEffort } : {}),
    }
    let response = await this.#request({
      ...body,
      response_format: { type: 'json_object' as const },
    }, signal)
    if (response.status === 400) {
      const excerpt = await response.text()
      if (/response[_ -]?format/i.test(excerpt)) {
        response = await this.#request(body, signal)
      } else {
        throw this.#httpError(response.status, excerpt)
      }
    }
    if (!response.ok) throw this.#httpError(response.status, await response.text())
    const payload: unknown = await response.json()
    const parsed = GatewayResponse.safeParse(payload)
    if (!parsed.success) throw new Error('AI gateway returned an unexpected response shape')
    return parsed.data.choices[0]!.message.content
  }

  #request(body: object, signal: AbortSignal): Promise<Response> {
    return this.#fetch(`${this.#baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    })
  }

  #httpError(status: number, body: string): Error {
    const excerpt = this.#redact(body.replace(/\s+/g, ' ').trim()).slice(0, BODY_EXCERPT_LENGTH)
    return new Error(`AI gateway HTTP ${status}${excerpt ? `: ${excerpt}` : ''}`)
  }

  #safeError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error)
    return new Error(this.#redact(message))
  }

  #redact(value: string): string {
    return this.apiKey ? value.split(this.apiKey).join('[redacted]') : value
  }
}

/**
 * OpenAI-style JSON mode requires the word "JSON" in the messages (this gateway answers 502 without
 * it), and our prompts do not always spell out field names. Append the exact expected shape.
 */
export function jsonSystemPrompt(system: string, schema: z.ZodType): string {
  let shape = ''
  try {
    shape = JSON.stringify(z.toJSONSchema(schema))
  } catch {
    // Some schemas (transforms, lazies) cannot be expressed; the JSON instruction alone still applies.
  }
  return `${system}\n\nRespond with exactly one JSON object and nothing else.${shape ? ` It must match this JSON Schema: ${shape}` : ''}`
}
