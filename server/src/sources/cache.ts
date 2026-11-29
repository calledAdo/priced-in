export interface CacheEntry<T> {
  expiresAt: number
  value: T
}

export class TimedCache<T> {
  #entry: CacheEntry<T> | undefined

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(): T | undefined {
    return this.#entry && this.#entry.expiresAt > this.now() ? this.#entry.value : undefined
  }

  set(value: T): T {
    this.#entry = { value, expiresAt: this.now() + this.ttlMs }
    return value
  }
}

export class KeyedTimedCache<T> {
  readonly #entries = new Map<string, CacheEntry<T>>()

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): T | undefined {
    const entry = this.#entries.get(key)
    return entry && entry.expiresAt > this.now() ? entry.value : undefined
  }

  set(key: string, value: T): T {
    this.#entries.set(key, { value, expiresAt: this.now() + this.ttlMs })
    return value
  }
}
