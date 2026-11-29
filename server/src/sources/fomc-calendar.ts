import type { ClaimSource } from '@pricedin/shared'
import { z } from 'zod'
import { TimedCache } from './cache.js'
import { easternDateTimeToEpoch } from './time.js'
import type { ClaimConfirmer, ClaimContext, SourceHttpClient } from './types.js'

export const FOMC_CALENDAR_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm'
const CACHE_MS = 12 * 60 * 60_000
const FED_CLAIM = /\b(?:federal reserve|fed|fomc|powell|chair)\b/i

const MeetingSchema = z.object({ year: z.number().int(), month: z.number().int(), decisionDay: z.number().int() })
type Meeting = z.infer<typeof MeetingSchema>

export class FomcCalendarConfirmer implements ClaimConfirmer {
  readonly name = 'fomc-calendar'
  readonly #cache: TimedCache<Meeting[]>

  constructor(
    private readonly http: SourceHttpClient,
    private readonly now: () => number = Date.now,
  ) {
    this.#cache = new TimedCache(CACHE_MS, now)
  }

  async confirm(context: ClaimContext): Promise<ClaimSource | undefined> {
    if (context.presetId !== 'fed' && !FED_CLAIM.test(`${context.text} ${context.quote}`)) return undefined
    const meetings = await this.#meetings()
    const match = meetings.find((meeting) => {
      const startsAt = easternDateTimeToEpoch(meeting.year, meeting.month, meeting.decisionDay, 14, 0)
      return context.saidAt >= startsAt && context.saidAt <= startsAt + 2 * 60 * 60_000
    })
    if (!match) return undefined
    const detail = `${match.year}-${pad(match.month)}-${pad(match.decisionDay)}`
    return {
      tier: 'ATTRIBUTED',
      kind: 'fomc_calendar',
      label: 'FOMC presser, live',
      detail,
      url: FOMC_CALENDAR_URL,
      checkedAt: this.now(),
    }
  }

  async #meetings(): Promise<Meeting[]> {
    const cached = this.#cache.get()
    if (cached) return cached
    return this.#cache.set(parseFomcMeetingDates(await this.http.text(FOMC_CALENDAR_URL)))
  }
}

export function parseFomcMeetingDates(htmlValue: unknown): Meeting[] {
  const html = z.string().min(1).parse(htmlValue)
  const markers: Array<{ index: number; year?: number; month?: number; days?: string }> = []
  for (const match of html.matchAll(/<a\s+id="[^"]+">(\d{4})\s+FOMC Meetings<\/a>/gi)) {
    markers.push({ index: match.index, year: Number(match[1]) })
  }
  const meetingPattern = /<div[^>]*fomc-meeting__month[^>]*>\s*<strong>([A-Za-z]+)<\/strong>\s*<\/div>\s*<div[^>]*fomc-meeting__date[^>]*>([^<]+)<\/div>/gi
  for (const match of html.matchAll(meetingPattern)) {
    markers.push({ index: match.index, month: monthNumber(match[1]!), days: match[2] })
  }
  markers.sort((left, right) => left.index - right.index)

  let year: number | undefined
  const meetings: Meeting[] = []
  for (const marker of markers) {
    if (marker.year !== undefined) {
      year = marker.year
      continue
    }
    if (year === undefined || marker.month === undefined || marker.days === undefined) continue
    const days = marker.days.replace(/[^0-9\-]/g, '').split('-').map(Number)
    const decisionDay = days.at(-1)
    if (!decisionDay || decisionDay > 31) continue
    let decisionMonth = marker.month
    if (days.length > 1 && decisionDay < days[0]!) decisionMonth += 1
    meetings.push(MeetingSchema.parse({ year, month: decisionMonth, decisionDay }))
  }
  return meetings
}

function monthNumber(value: string): number | undefined {
  const months = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ]
  const index = months.indexOf(value.toLocaleLowerCase('en-US'))
  return index < 0 ? undefined : index + 1
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}
