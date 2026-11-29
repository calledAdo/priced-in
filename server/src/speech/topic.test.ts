import { describe, expect, it, vi } from 'vitest'
import { DeepgramTopicCapture, UnavailableTopicCapture } from './topic.js'

describe('DeepgramTopicCapture', () => {
  it('buffers PCM and sends it to the prerecorded endpoint', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'Fed meeting' }] }] } }),
      ),
    )
    const capture = new DeepgramTopicCapture('secret', fetchMock)
    capture.begin()
    capture.pushAudio(Buffer.from([1, 2]))
    capture.pushAudio(Buffer.from([3, 4]))

    await expect(capture.end()).resolves.toBe('Fed meeting')
    const [url, request] = fetchMock.mock.calls[0]!
    expect(String(url)).toContain('model=nova-3')
    expect(request?.method).toBe('POST')
    expect(request?.body).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(new Headers(request?.headers).get('Authorization')).toBe('Token secret')
  })

  it('returns a clear no-key/demo response without making a request', async () => {
    await expect(new UnavailableTopicCapture().end()).resolves.toContain('DEEPGRAM_API_KEY')
  })
})
