import { describe, expect, it, vi } from 'vitest'
import { AudioBatcher, levelBar, pcmRms } from './audio.js'

describe('audio helpers', () => {
  it('calculates signed 16-bit little-endian RMS', () => {
    const pcm = new Uint8Array(4)
    const view = new DataView(pcm.buffer)
    view.setInt16(0, 16_384, true)
    view.setInt16(2, -16_384, true)
    expect(pcmRms(pcm)).toBeCloseTo(0.5)
    expect(levelBar(0)).toBe('─'.repeat(8))
    expect(levelBar(1)).toBe('━'.repeat(8))
  })

  it('batches frames at the configured byte target', () => {
    const send = vi.fn((_frame: Uint8Array) => true)
    const batcher = new AudioBatcher(send, 6)
    batcher.add(Uint8Array.from([1, 2, 3]))
    expect(send).not.toHaveBeenCalled()
    batcher.add(Uint8Array.from([4, 5, 6]))
    expect(send).toHaveBeenCalledOnce()
    expect([...send.mock.calls[0]![0]]).toEqual([1, 2, 3, 4, 5, 6])
  })
})
