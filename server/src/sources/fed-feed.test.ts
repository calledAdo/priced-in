import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { FED_PRESS_FEED_URL, FED_SPEECHES_FEED_URL, FedFeedConfirmer, parseFedRss } from './fed-feed.js'
import { FakeSourceHttpClient } from './test-helpers.js'

const PAGE_URL = 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20260617a.htm'

describe('FedFeedConfirmer', () => {
  it('matches a normalized quote in a fetched official page', async () => {
    const { confirmer, press } = await setup()
    expect(parseFedRss(press)[0]).toMatchObject({ link: PAGE_URL, publishedAt: Date.parse('2026-06-17T18:00:00Z') })
    await expect(confirmer.confirm(context('The Committee decided to maintain the target range for the federal funds rate at 3 1/2 to 3 3/4 percent.', Date.parse('2026-06-17T18:01:00Z')))).resolves.toMatchObject({
      tier: 'OFFICIAL', kind: 'fed_feed', label: 'federalreserve.gov 14:00', url: PAGE_URL,
    })
  })

  it('marks OFFICIAL only when the claim wording appears in the official text', async () => {
    const { confirmer } = await setup()
    await expect(
      confirmer.confirm(context('decided to maintain the target range for the federal funds rate at 3-1/2 to 3-3/4 percent', Date.parse('2026-06-17T18:00:00Z'))),
    ).resolves.toMatchObject({ tier: 'OFFICIAL', kind: 'fed_feed' })
  })

  it('a wrong-direction rumour sharing policy terms is not OFFICIAL', async () => {
    const { confirmer } = await setup()
    const rumour = await confirmer.confirm(context('Fed cuts the target range by 50 basis points to 3-1/2 percent', Date.parse('2026-06-17T18:00:00Z')))
    expect(rumour?.tier).not.toBe('OFFICIAL')
  })

  it('matches two distinctive statement terms as ATTRIBUTED but not generic text', async () => {
    const { confirmer } = await setup()
    await expect(confirmer.confirm(context('The target range and ample reserves remain unchanged.', Date.parse('2026-06-17T18:00:00Z')))).resolves.toMatchObject({ tier: 'ATTRIBUTED', label: expect.stringContaining('Fed statement out') })
    await expect(confirmer.confirm(context('The economy remains important.', Date.parse('2026-06-17T18:00:00Z')))).resolves.toBeUndefined()
  })

  it('honours the inclusive three-hours-before and six-hours-after publication window', async () => {
    const { confirmer } = await setup()
    const quote = 'The target range and ample reserves remain unchanged.'
    await expect(confirmer.confirm(context(quote, Date.parse('2026-06-17T21:00:00Z')))).resolves.toBeDefined()
    await expect(confirmer.confirm(context(quote, Date.parse('2026-06-17T12:00:00Z')))).resolves.toBeDefined()
    await expect(confirmer.confirm(context(quote, Date.parse('2026-06-17T21:00:00.001Z')))).resolves.toBeUndefined()
    await expect(confirmer.confirm(context(quote, Date.parse('2026-06-17T11:59:59.999Z')))).resolves.toBeUndefined()
  })
})

async function setup() {
  const [press, speeches, page] = await Promise.all([
    readFile(new URL('./__fixtures__/press-monetary.xml', import.meta.url), 'utf8'),
    readFile(new URL('./__fixtures__/speeches.xml', import.meta.url), 'utf8'),
    readFile(new URL('./__fixtures__/fed-statement.html', import.meta.url), 'utf8'),
  ])
  const http = new FakeSourceHttpClient(new Map([[FED_PRESS_FEED_URL, press], [FED_SPEECHES_FEED_URL, speeches], [PAGE_URL, page]]))
  return { confirmer: new FedFeedConfirmer(http, () => Date.parse('2026-06-17T18:02:00Z')), press }
}

function context(quote: string, saidAt: number) {
  return { text: quote, quote, saidAt, presetId: 'fed', marketQuestion: 'Will the Fed cut?', mode: 'live' as const }
}
