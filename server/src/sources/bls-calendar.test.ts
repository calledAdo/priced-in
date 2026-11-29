import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { BLS_ICAL_URL, BlsCalendarConfirmer, parseBlsIcal } from './bls-calendar.js'
import { FakeSourceHttpClient } from './test-helpers.js'

describe('BlsCalendarConfirmer', () => {
  it('parses real iCal events with correct EST and EDT offsets', async () => {
    const ical = await fixture()
    const releases = parseBlsIcal(ical)
    expect(releases).toContainEqual({ title: 'Consumer Price Index', releasedAt: Date.parse('2026-01-13T13:30:00Z') })
    expect(releases).toContainEqual({ title: 'Consumer Price Index', releasedAt: Date.parse('2026-03-11T12:30:00Z') })
  })

  it('matches the release type at the zero and 90-minute edges', async () => {
    const confirmer = await create()
    await expect(confirmer.confirm(context('CPI just came in hot', '2026-03-11T12:30:00Z'))).resolves.toMatchObject({ tier: 'ATTRIBUTED', label: 'BLS Consumer Price Index 8:30 ET' })
    await expect(confirmer.confirm(context('CPI just came in hot', '2026-03-11T14:00:00Z'))).resolves.toMatchObject({ tier: 'ATTRIBUTED' })
    await expect(confirmer.confirm(context('CPI just came in hot', '2026-03-11T14:00:00.001Z'))).resolves.toBeUndefined()
  })

  it('keeps an off-calendar CPI claim unconfirmed with an evidence note', async () => {
    const confirmer = await create()
    await expect(confirmer.confirm(context('CPI just came in hot', '2026-03-12T12:31:00Z'))).resolves.toMatchObject({
      tier: 'UNCONFIRMED', kind: 'bls_calendar', detail: 'no BLS release today',
    })
    await expect(confirmer.confirm(context('The Fed changed rates', '2026-03-12T12:31:00Z'))).resolves.toBeUndefined()
  })
})

async function fixture(): Promise<string> {
  return readFile(new URL('./__fixtures__/bls.ics', import.meta.url), 'utf8')
}

async function create(): Promise<BlsCalendarConfirmer> {
  return new BlsCalendarConfirmer(new FakeSourceHttpClient(new Map([[BLS_ICAL_URL, await fixture()]])))
}

function context(text: string, iso: string) {
  return { text, quote: text, saidAt: Date.parse(iso), marketQuestion: 'Will CPI exceed expectations?', mode: 'group' as const }
}
