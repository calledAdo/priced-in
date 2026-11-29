import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { FOMC_CALENDAR_URL, FomcCalendarConfirmer, parseFomcMeetingDates } from './fomc-calendar.js'
import { FakeSourceHttpClient } from './test-helpers.js'

const fixtureUrl = new URL('./__fixtures__/fomc-calendar.html', import.meta.url)

describe('FomcCalendarConfirmer', () => {
  it('parses real meeting rows and handles EST and EDT decision windows', async () => {
    const html = await readFile(fixtureUrl, 'utf8')
    expect(parseFomcMeetingDates(html)).toContainEqual({ year: 2026, month: 3, decisionDay: 18 })
    const now = Date.parse('2026-03-18T18:00:00Z')
    const confirmer = new FomcCalendarConfirmer(
      new FakeSourceHttpClient(new Map([[FOMC_CALENDAR_URL, html]])),
      () => now,
    )

    await expect(confirmer.confirm(context(Date.parse('2026-01-28T19:00:00Z')))).resolves.toMatchObject({ tier: 'ATTRIBUTED' })
    await expect(confirmer.confirm(context(Date.parse('2026-03-18T18:00:00Z')))).resolves.toMatchObject({
      kind: 'fomc_calendar', detail: '2026-03-18',
    })
  })

  it('includes 2:00-4:00 ET edges and rejects unrelated or late claims', async () => {
    const html = await readFile(fixtureUrl, 'utf8')
    const confirmer = new FomcCalendarConfirmer(new FakeSourceHttpClient(new Map([[FOMC_CALENDAR_URL, html]])))
    await expect(confirmer.confirm(context(Date.parse('2026-06-17T18:00:00Z')))).resolves.toBeDefined()
    await expect(confirmer.confirm(context(Date.parse('2026-06-17T20:00:00Z')))).resolves.toBeDefined()
    await expect(confirmer.confirm(context(Date.parse('2026-06-17T20:00:00.001Z')))).resolves.toBeUndefined()
    await expect(confirmer.confirm({
      ...context(Date.parse('2026-06-17T18:30:00Z')),
      text: 'Bitcoin moved.',
      quote: 'Bitcoin moved.',
    })).resolves.toBeUndefined()
  })
})

function context(saidAt: number) {
  return { text: 'Chair Powell is speaking at the FOMC.', quote: 'Powell is speaking', saidAt, marketQuestion: 'Will the Fed cut?', mode: 'live' as const }
}
