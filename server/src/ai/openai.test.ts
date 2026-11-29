import { z } from 'zod'
import { describe, expect, it, vi } from 'vitest'
import { jsonSystemPrompt, OpenAiCompatibleClient } from './openai.js'

const schema = z.object({ answer: z.string() })

function completion(content: string): Response {
  return Response.json({ choices: [{ message: { content } }] })
}

describe('OpenAiCompatibleClient', () => {
  it('strips JSON fences and preserves the configured base URL', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => completion('```json\n{"answer":"yes"}\n```'))
    const client = new OpenAiCompatibleClient(
      'https://gateway.example/v1/',
      'secret-key',
      'model-a',
      { fetch: fetchImpl },
    )

    await expect(client.completeJson({
      system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 100,
    })).resolves.toEqual({ answer: 'yes' })
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://gateway.example/v1/chat/completions',
      expect.any(Object),
    )
  })

  it('retries invalid JSON once and then returns null', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => completion('not-json'))
    const client = new OpenAiCompatibleClient('https://gateway.example', 'key', 'model', {
      fetch: fetchImpl,
    })

    await expect(client.completeJson({
      system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 100,
    })).resolves.toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('retries a response_format rejection without that field', async () => {
    const bodies: unknown[] = []
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as unknown)
      return bodies.length === 1
        ? new Response('response_format is unsupported', { status: 400 })
        : completion('{"answer":"ok"}')
    })
    const client = new OpenAiCompatibleClient('https://gateway.example', 'key', 'model', {
      fetch: fetchImpl,
    })

    await expect(client.completeJson({
      system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 100,
    })).resolves.toEqual({ answer: 'ok' })
    expect(bodies[0]).toMatchObject({ response_format: { type: 'json_object' } })
    expect(bodies[1]).not.toHaveProperty('response_format')
  })

  it('aborts at the requested timeout', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    })
    const client = new OpenAiCompatibleClient('https://gateway.example', 'key', 'model', {
      fetch: fetchImpl,
    })

    await expect(client.completeJson({
      system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 5,
    })).rejects.toThrow('timed out after 5 ms')
  })

  it('never includes the API key in an HTTP error', async () => {
    const key = 'highly-secret-value'
    const client = new OpenAiCompatibleClient('https://gateway.example', key, 'model', {
      fetch: async () => new Response(`bad credential ${key}`, { status: 401 }),
    })

    const operation = client.completeJson({
      system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 100,
    })
    await expect(operation).rejects.toThrow('HTTP 401')
    await expect(operation).rejects.not.toThrow(key)
  })

  it('always tells the model to answer in JSON and names the expected fields', () => {
    const prompt = jsonSystemPrompt('Route claims.', z.object({ isClaim: z.boolean(), queries: z.array(z.string()) }))
    expect(prompt).toContain('JSON')
    expect(prompt).toContain('isClaim')
    expect(prompt).toContain('queries')
  })

  it('sends reasoning_effort only when configured', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return completion('{"answer":"ok"}')
    })
    const input = { system: 'system', user: 'user', schema, maxTokens: 20, timeoutMs: 100 }
    await new OpenAiCompatibleClient('https://g.example', 'k', 'm', { fetch: fetchImpl, reasoningEffort: 'low' }).completeJson(input)
    await new OpenAiCompatibleClient('https://g.example', 'k', 'm', { fetch: fetchImpl }).completeJson(input)
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'low' })
    expect(bodies[1]).not.toHaveProperty('reasoning_effort')
  })
})
