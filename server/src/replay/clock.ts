import type { SessionClock, TimerHandle } from '../session/session.js'

export class ReplayClock implements SessionClock {
  readonly virtualStartMs: number
  readonly #realStartMs: number

  constructor(
    readonly speed = 1,
    private readonly realNow: () => number = Date.now,
  ) {
    if (!Number.isFinite(speed) || speed <= 0) throw new RangeError('Replay speed must be positive')
    this.#realStartMs = realNow()
    this.virtualStartMs = this.#realStartMs
  }

  now(): number {
    return this.virtualStartMs + (this.realNow() - this.#realStartMs) * this.speed
  }

  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    return setInterval(callback, Math.max(1, intervalMs / this.speed))
  }

  clearInterval(handle: TimerHandle): void {
    clearInterval(handle)
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    return setTimeout(callback, Math.max(0, delayMs / this.speed))
  }

  clearTimeout(handle: TimerHandle): void {
    clearTimeout(handle)
  }

  realDelayUntil(virtualTimestampMs: number): number {
    return Math.max(0, (virtualTimestampMs - this.now()) / this.speed)
  }
}
