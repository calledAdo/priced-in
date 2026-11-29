import type { ClaimSource } from '@pricedin/shared'
import { z } from 'zod'
import { TimedCache } from './cache.js'
import { easternDateKey, easternDateTimeToEpoch } from './time.js'
import type { ClaimConfirmer, ClaimContext, SourceHttpClient } from './types.js'

export const BLS_ICAL_URL = 'https://www.bls.gov/schedule/news_release/bls.ics'
export const BLS_SCHEDULE_URL = 'https://www.bls.gov/schedule/news_release/'
const CACHE_MS = 12 * 60 * 60_000
const WINDOW_MS = 90 * 60_000

const BlsReleaseSchema = z.object({
  title: z.string().min(1),
  releasedAt: z.number().int(),
})
export type BlsRelease = z.infer<typeof BlsReleaseSchema>

export class BlsCalendarConfirmer implements ClaimConfirmer {
  readonly name = 'bls-calendar'
  readonly #cache: TimedCache<BlsRelease[]>

  constructor(
    private readonly http: SourceHttpClient,
    private readonly now: () => number = Date.now,
  ) {
    this.#cache = new TimedCache(CACHE_MS, now)
  }

  async confirm(context: ClaimContext): Promise<ClaimSource | undefined> {
    const expectedTitles = claimReleaseTitles(`${context.text} ${context.quote}`)
    if (expectedTitles.length === 0) return undefined
    const releases = await this.#releases()
    const match = blsReleaseNear(context.saidAt, releases, expectedTitles)
    if (match) {
      return {
        tier: 'ATTRIBUTED',
        kind: 'bls_calendar',
        label: `BLS ${match.title} 8:30 ET`,
        url: BLS_SCHEDULE_URL,
        checkedAt: this.now(),
      }
    }
    const releaseToday = releases.some((release) => easternDateKey(release.releasedAt) === easternDateKey(context.saidAt))
    if (!releaseToday) {
      return {
        tier: 'UNCONFIRMED',
        kind: 'bls_calendar',
        label: 'BLS schedule checked',
        url: BLS_SCHEDULE_URL,
        detail: 'no BLS release today',
        checkedAt: this.now(),
      }
    }
    return undefined
  }

  async blsReleaseNear(saidAt: number): Promise<BlsRelease | undefined> {
    return blsReleaseNear(saidAt, await this.#releases())
  }

  async #releases(): Promise<BlsRelease[]> {
    const cached = this.#cache.get()
    if (cached) return cached
    return this.#cache.set(parseBlsIcal(await this.http.text(BLS_ICAL_URL)))
  }
}

export function parseBlsIcal(icalValue: unknown): BlsRelease[] {
  const ical = z.string().min(1).parse(icalValue).replace(/\r?\n[ \t]/g, '')
  const releases: BlsRelease[] = []
  for (const eventMatch of ical.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/g)) {
    const event = eventMatch[1]!
    const dateMatch = /DTSTART(?:;TZID=(?:US-Eastern|America\/New_York))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})\d{2}/.exec(event)
    const title = /^SUMMARY:(.+)$/m.exec(event)?.[1]?.trim()
    if (!dateMatch || !title) continue
    const [, year, month, day, hour, minute] = dateMatch
    releases.push(BlsReleaseSchema.parse({
      title,
      releasedAt: easternDateTimeToEpoch(Number(year), Number(month), Number(day), Number(hour), Number(minute)),
    }))
  }
  return releases
}

export function blsReleaseNear(
  saidAt: number,
  releases: readonly BlsRelease[],
  expectedTitles: readonly string[] = ['Consumer Price Index', 'Employment Situation', 'Producer Price Index'],
): BlsRelease | undefined {
  return releases.find((release) =>
    expectedTitles.includes(release.title) &&
    saidAt >= release.releasedAt &&
    saidAt <= release.releasedAt + WINDOW_MS,
  )
}

function claimReleaseTitles(text: string): string[] {
  const titles: string[] = []
  if (/\b(?:cpi|consumer price index)\b/i.test(text)) titles.push('Consumer Price Index')
  if (/\b(?:jobs?|payrolls?|unemployment|employment situation)\b/i.test(text)) titles.push('Employment Situation')
  if (/\b(?:ppi|producer price index)\b/i.test(text)) titles.push('Producer Price Index')
  return titles
}
