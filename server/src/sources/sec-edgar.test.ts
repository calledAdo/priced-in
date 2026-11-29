import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { SEC_TICKERS_URL, SecEdgarConfirmer, findMentionedCompany, selectFiling } from './sec-edgar.js'
import { FakeSourceHttpClient } from './test-helpers.js'

const SUBMISSIONS_URL = 'https://data.sec.gov/submissions/CIK0000320193.json'

describe('SecEdgarConfirmer', () => {
  it('matches an exact company name or explicit ticker and sends the configured user agent', async () => {
    const { confirmer, http } = await setup()
    const saidAt = Date.parse('2026-11-09T21:31:00Z')
    await expect(confirmer.confirm(context('Apple Inc. filed a material update.', saidAt))).resolves.toMatchObject({
      tier: 'ATTRIBUTED', kind: 'sec_filing', label: 'SEC 8-K 2026-11-09',
    })
    await expect(confirmer.confirm(context('$AAPL filed a material update.', saidAt))).resolves.toBeDefined()
    expect(http.requests[0]?.init?.headers).toMatchObject({ 'User-Agent': 'Priced In test contact@example.invalid' })
  })

  it('does not confuse ordinary words with ticker symbols', async () => {
    const tickers = JSON.parse(await readFile(new URL('./__fixtures__/company-tickers.json', import.meta.url), 'utf8')) as Record<string, { cik_str: number; ticker: string; title: string }>
    const companies = Object.values(tickers)
    expect(findMentionedCompany('Apple pie futures are rising.', companies)).toBeUndefined()
    expect(findMentionedCompany('Tesla, Inc. filed today.', companies)?.ticker).toBe('TSLA')
    expect(findMentionedCompany('The filing was by (TSLA).', companies)?.ticker).toBe('TSLA')
  })

  it('includes filing-window edges and prefers listed material forms', async () => {
    const payload = {
      filings: { recent: {
        accessionNumber: ['a', 'b', 'c'],
        filingDate: ['2026-01-01', '2026-01-02', '2026-01-02'],
        acceptanceDateTime: ['2026-01-01T12:00:00Z', '2026-01-02T11:59:00Z', '2026-01-02T12:00:00Z'],
        form: ['10-Q', '8-K', 'S-1'],
      } },
    }
    expect(selectFiling(payload, Date.parse('2026-01-02T12:00:00Z'))?.form).toBe('8-K')
    expect(selectFiling(payload, Date.parse('2026-01-02T10:00:00Z'))?.form).toBe('8-K')
    expect(selectFiling(payload, Date.parse('2026-01-02T12:00:00.001Z'))?.accessionNumber).not.toBe('a')
  })
})

async function setup() {
  const [tickersRaw, submissionsRaw] = await Promise.all([
    readFile(new URL('./__fixtures__/company-tickers.json', import.meta.url), 'utf8'),
    readFile(new URL('./__fixtures__/apple-submissions.json', import.meta.url), 'utf8'),
  ])
  const http = new FakeSourceHttpClient(new Map([
    [SEC_TICKERS_URL, JSON.parse(tickersRaw) as unknown],
    [SUBMISSIONS_URL, JSON.parse(submissionsRaw) as unknown],
  ]))
  const limiter = { run: <T>(operation: () => Promise<T>) => operation() }
  return { confirmer: new SecEdgarConfirmer(http, 'Priced In test contact@example.invalid', Date.now, limiter), http }
}

function context(text: string, saidAt: number) {
  return { text, quote: text, saidAt, marketQuestion: 'Will the company file?', mode: 'group' as const }
}
