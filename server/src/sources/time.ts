const EASTERN_TIME_ZONE = 'America/New_York'

interface DateTimeParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const easternFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: EASTERN_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

export function easternParts(epochMs: number): DateTimeParts {
  const values = Object.fromEntries(
    easternFormatter
      .formatToParts(epochMs)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: values.year!,
    month: values.month!,
    day: values.day!,
    hour: values.hour!,
    minute: values.minute!,
    second: values.second!,
  }
}

/** Convert an Eastern wall-clock time using the timezone database, including EST/EDT transitions. */
export function easternDateTimeToEpoch(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const desiredAsUtc = Date.UTC(year, month - 1, day, hour, minute)
  let candidate = desiredAsUtc
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const actual = easternParts(candidate)
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    )
    candidate += desiredAsUtc - actualAsUtc
  }
  return candidate
}

export function easternDateKey(epochMs: number): string {
  const value = easternParts(epochMs)
  return `${value.year}-${pad(value.month)}-${pad(value.day)}`
}

export function easternTime(epochMs: number): string {
  const value = easternParts(epochMs)
  return `${pad(value.hour)}:${pad(value.minute)}`
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}
