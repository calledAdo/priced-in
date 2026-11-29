import type { z } from 'zod'

export interface AiCompletionInput<T> {
  system: string
  user: string
  schema: z.ZodType<T>
  maxTokens: number
  timeoutMs: number
}

export interface AiClient {
  completeJson<T>(input: AiCompletionInput<T>): Promise<T | null>
}
