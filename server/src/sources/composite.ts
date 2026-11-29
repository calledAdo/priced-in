import { raiseClaimSource, type ClaimSource } from '@pricedin/shared'
import type { ClaimConfirmer, ClaimContext } from './types.js'

const DEFAULT_BUDGET_MS = 1_500

export class CompositeConfirmer implements ClaimConfirmer {
  readonly name = 'official-source-composite'
  readonly #reportedErrors = new Set<string>()

  constructor(
    private readonly confirmers: readonly ClaimConfirmer[],
    private readonly reportError: (error: Error) => void = (error) => console.error(error.message),
    private readonly budgetMs = DEFAULT_BUDGET_MS,
  ) {}

  async confirm(context: ClaimContext): Promise<ClaimSource | undefined> {
    const results: Array<ClaimSource | undefined> = new Array(this.confirmers.length)
    const pending = this.confirmers.map(async (confirmer, index) => {
      try {
        results[index] = await confirmer.confirm(context)
      } catch (error) {
        this.#reportOnce(confirmer.name, error)
      }
    })

    let budget: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => {
        budget = setTimeout(resolve, this.budgetMs)
      }),
    ]).finally(() => clearTimeout(budget))

    return results.reduce<ClaimSource | undefined>(raiseClaimSource, undefined)
  }

  #reportOnce(name: string, error: unknown): void {
    if (this.#reportedErrors.has(name)) return
    this.#reportedErrors.add(name)
    const cause = error instanceof Error ? error : new Error(String(error))
    this.reportError(new Error(`${name} confirmer failed: ${cause.message}`, { cause }))
  }
}
