import { describe, expect, it, vi } from 'vitest'
import { HttpPairingGateway } from './pairing.js'

describe('HttpPairingGateway', () => {
  it('posts the device token and validates the pairing response', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ code: '123456', expiresAt: 1_100_000 }), { status: 200 }))
    const gateway = new HttpPairingGateway('http://localhost:8788/', 'device-token', fetchFn)

    await expect(gateway.requestCode()).resolves.toEqual({ code: '123456', expiresAt: 1_100_000 })
    expect(fetchFn).toHaveBeenCalledWith('http://localhost:8788/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceToken: 'device-token' }),
    })
  })

  it('rejects malformed codes instead of displaying untrusted data', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ code: 'not-six-digits', expiresAt: 1_100_000 }), { status: 200 }))
    const gateway = new HttpPairingGateway('http://localhost:8788', 'device-token', fetchFn)
    await expect(gateway.requestCode()).rejects.toThrow('six digits')
  })
})
