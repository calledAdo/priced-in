import type { z } from 'zod'

export function parseModelJson<T>(content: string, schema: z.ZodType<T>): T | null {
  const unfenced = content
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  try {
    const parsed: unknown = JSON.parse(unfenced)
    const result = schema.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export function repairUserPrompt(original: string, invalidContent: string): string {
  return `${original}\n\nYour previous response was invalid JSON or did not match the required schema. Return only a corrected JSON object. Previous response:\n${invalidContent.slice(0, 2_000)}`
}
