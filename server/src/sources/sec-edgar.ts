import type { ClaimSource } from '@pricedin/shared'
import { z } from 'zod'
import { KeyedTimedCache, TimedCache } from './cache.js'
import type { ClaimConfirmer, ClaimContext, SourceHttpClient } from './types.js'

export const SEC_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json'
const TICKERS_CACHE_MS = 24 * 60 * 60_000
const SUBMISSIONS_CACHE_MS = 5 * 60_000
const WINDOW_BEFORE_MS = 24 * 60 * 60_000
const WINDOW_AFTER_MS = 2 * 60 * 60_000
const PREFERRED_FORMS = ['8-K', '6-K', 'S-1', '19B-4', '424B'] as const

const CompanySchema = z.object({
  cik_str: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).transform(Number),
  ticker: z.string().min(1),
  title: z.string().min(1),
})
const CompaniesSchema = z.record(z.string(), CompanySchema)
export type SecCompany = z.infer<typeof CompanySchema>

const RecentFilingsSchema = z.object({
  accessionNumber: z.array(z.string()),
  filingDate: z.array(z.string()),
  acceptanceDateTime: z.array(z.string()).optional(),
  form: z.array(z.string()),
})
const SubmissionsSchema = z.object({
  filings: z.object({ recent: RecentFilingsSchema }),
})

export interface SecRequestLimiter {
  run<T>(operation: () => Promise<T>): Promise<T>
}

export class TenPerSecondLimiter implements SecRequestLimiter {
  #nextStartAt = 0

  constructor(private readonly now: () => number = Date.now) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const startsAt = Math.max(this.now(), this.#nextStartAt)
    this.#nextStartAt = startsAt + 100
    const delay = startsAt - this.now()
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay))
    return operation()
  }
}

interface Filing {
  accessionNumber: string
  filingDate: string
  acceptedAt: number
  form: string
}

export class SecEdgarConfirmer implements ClaimConfirmer {
  readonly name = 'sec-edgar'
  readonly #companiesCache: TimedCache<SecCompany[]>
  readonly #submissionsCache: KeyedTimedCache<unknown>
  readonly #headers: HeadersInit

  constructor(
    private readonly http: SourceHttpClient,
    userAgent: string,
    private readonly now: () => number = Date.now,
    private readonly limiter: SecRequestLimiter = new TenPerSecondLimiter(now),
  ) {
    if (!userAgent.trim()) throw new Error('SEC_USER_AGENT is required to enable SEC confirmation')
    this.#headers = { 'User-Agent': userAgent.trim(), Accept: 'application/json' }
    this.#companiesCache = new TimedCache(TICKERS_CACHE_MS, now)
    this.#submissionsCache = new KeyedTimedCache(SUBMISSIONS_CACHE_MS, now)
  }

  async confirm(context: ClaimContext): Promise<ClaimSource | undefined> {
    const company = findMentionedCompany(context.text, await this.#companies())
    if (!company) return undefined
    const cik = String(company.cik_str).padStart(10, '0')
    const payload = await this.#submissions(cik)
    const filing = selectFiling(payload, context.saidAt)
    if (!filing) return undefined
    const compactAccession = filing.accessionNumber.replace(/-/g, '')
    const url = `https://www.sec.gov/Archives/edgar/data/${company.cik_str}/${compactAccession}/${filing.accessionNumber}-index.html`
    // We confirm that the company filed with the SEC around the claim, not what the filing says,
    // so this is ATTRIBUTED (an official document exists to check), not OFFICIAL.
    return {
      tier: 'ATTRIBUTED',
      kind: 'sec_filing',
      label: `SEC ${filing.form.slice(0, 15)} ${filing.filingDate}`,
      url,
      detail: `${company.title} filed a ${filing.form}; contents not matched to the claim`.slice(0, 140),
      checkedAt: this.now(),
    }
  }

  async #companies(): Promise<SecCompany[]> {
    const cached = this.#companiesCache.get()
    if (cached) return cached
    const payload = await this.limiter.run(() => this.http.json(SEC_TICKERS_URL, { headers: this.#headers }))
    return this.#companiesCache.set(Object.values(CompaniesSchema.parse(payload)))
  }

  async #submissions(cik: string): Promise<unknown> {
    const cached = this.#submissionsCache.get(cik)
    if (cached) return cached
    const url = `https://data.sec.gov/submissions/CIK${cik}.json`
    const payload = await this.limiter.run(() => this.http.json(url, { headers: this.#headers }))
    return this.#submissionsCache.set(cik, payload)
  }
}

export function findMentionedCompany(text: string, companies: readonly SecCompany[]): SecCompany | undefined {
  const lowerText = text.toLocaleLowerCase('en-US')
  return companies.find((company) => {
    const ticker = escapeRegExp(company.ticker)
    const tickerMention = new RegExp(`(?:\\$${ticker}\\b|\\(${ticker}\\))`, 'i').test(text)
    const companyMention = lowerText.includes(company.title.toLocaleLowerCase('en-US'))
    return tickerMention || companyMention
  })
}

export function selectFiling(payload: unknown, saidAt: number): Filing | undefined {
  const recent = SubmissionsSchema.parse(payload).filings.recent
  const filings: Filing[] = []
  const length = Math.min(recent.accessionNumber.length, recent.filingDate.length, recent.form.length)
  for (let index = 0; index < length; index += 1) {
    const filingDate = recent.filingDate[index]!
    const accepted = recent.acceptanceDateTime?.[index]
    const acceptedAt = Date.parse(accepted ?? `${filingDate}T12:00:00Z`)
    if (!Number.isFinite(acceptedAt) || acceptedAt < saidAt - WINDOW_BEFORE_MS || acceptedAt > saidAt + WINDOW_AFTER_MS) continue
    filings.push({
      accessionNumber: recent.accessionNumber[index]!,
      filingDate,
      acceptedAt,
      form: recent.form[index]!,
    })
  }
  return filings.sort((left, right) => {
    const preference = formPriority(left.form) - formPriority(right.form)
    return preference || Math.abs(left.acceptedAt - saidAt) - Math.abs(right.acceptedAt - saidAt)
  })[0]
}

function formPriority(form: string): number {
  const upper = form.toUpperCase()
  const index = PREFERRED_FORMS.findIndex((preferred) => upper.startsWith(preferred))
  return index < 0 ? PREFERRED_FORMS.length : index
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
