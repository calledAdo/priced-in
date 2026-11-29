export interface SearchQueryDeriver {
  derive(text: string): Promise<string | null>
}

export const CLAIM_SIGNAL =
  /\b(?:approve[sd]?|reject(?:s|ed)?|delay(?:s|ed)?|launch(?:es|ed)?|list(?:s|ed|ing)?|hack(?:ed)?|exploit(?:ed)?|cut(?:s)?|hik(?:e|es|ed)|raise[sd]?|lower(?:s|ed)?|pass(?:es|ed)?|sign(?:s|ed)?|win(?:s)?|lose[sd]?|resign(?:s|ed)?|appoint(?:s|ed)?|ban(?:s|ned)?|settle[sd]?|file[sd]?|acquire[sd]?|merge[sd]?|default(?:s|ed)?|ceasefire|indict(?:s|ed)?|announce[sd]?|confirm(?:s|ed)?|headlin(?:e|es|ed|ing)|delist(?:s|ed)?|halt(?:s|ed)?|suspend(?:s|ed)?|postpone[sd]?|cancel(?:s|ed|led)?|elect(?:s|ed)?|nominat(?:e|es|ed))\b/i

const QUERY_STOP_WORDS = new Set([
  'about', 'after', 'again', 'already', 'before', 'being', 'could', 'decision', 'from',
  'have', 'into', 'market', 'next', 'said', 'says', 'that', 'their', 'there', 'they',
  'this', 'until', 'will', 'with', 'would',
])

export class HeuristicSearchQueryDeriver implements SearchQueryDeriver {
  async derive(text: string): Promise<string | null> {
    if (!hasClaimSignal(text)) return null
    const words = text.match(/[A-Za-z0-9][A-Za-z0-9'-]*/g) ?? []
    const query = words
      .filter((word) => word.length >= 3 && !QUERY_STOP_WORDS.has(word.toLocaleLowerCase('en-US')))
      .slice(0, 10)
      .join(' ')
    return query || null
  }
}

export function hasClaimSignal(text: string): boolean {
  return CLAIM_SIGNAL.test(text)
}
