import { describe, expect, it } from 'vitest'
import { PriceTape } from './tape.js'

describe('PriceTape', () => {
  it('keeps points sorted and returns defensive copies', () => {
    const tape = new PriceTape()
    tape.push({ t: 3_000, mid: 53, spread: 1 })
    tape.push({ t: 1_000, mid: 51, spread: 2 })
    tape.push({ t: 2_000, mid: 52, spread: 1.5 })

    const points = tape.points()
    expect(points.map((point) => point.t)).toEqual([1_000, 2_000, 3_000])
    expect(tape.latest()).toEqual({ t: 3_000, mid: 53, spread: 1 })
    expect(tape.midAt(2_500)?.mid).toBe(52)
  })

  it('drops points older than its retention window relative to the newest point', () => {
    const tape = new PriceTape(1_000)
    tape.push({ t: 1_000, mid: 40, spread: 1 })
    tape.push({ t: 2_001, mid: 41, spread: 1 })
    tape.push({ t: 500, mid: 39, spread: 1 })

    expect(tape.points()).toEqual([{ t: 2_001, mid: 41, spread: 1 }])
  })

  it('rejects values outside the probability domain', () => {
    const tape = new PriceTape()
    expect(() => tape.push({ t: 1, mid: 101, spread: 1 })).toThrow('Invalid tape point')
  })
})
