import { type CallCard, type ClaimSource, type CrossVenueRelation, type Preset, type RelatedVerdict, type Verdict } from '@pricedin/shared'
import { cleanLine, sanitizeLensText, truncate, type Layout, type TextColor, type TextSpec } from './layout.js'
import type { UiEvent } from './events.js'

export interface Screen<State> {
  layout(state: State): Layout
  handle(event: UiEvent, state: State): void | Promise<void>
}

const fullText = (id: number, name: string, y: number, height: number, content: string, color: TextColor, capture = false): TextSpec => ({
  kind: 'text',
  id,
  name,
  x: 12,
  y,
  width: 552,
  height,
  content: wrapLensLines(sanitizeLensText(content)),
  color,
  capture,
})

export interface PairView {
  code?: string
  botUsername?: string
  detail?: string
}

export function pairLayout(view: PairView = {}): Layout {
  const code = view.code ?? '------'
  const bot = view.botUsername ? `@${view.botUsername}` : 'the Priced In? bot'
  const instruction = view.code ? `Send /pair ${view.code} to ${bot}` : 'Requesting a pairing code…'
  return {
    key: 'pair',
    containers: [
      fullText(1, 'pairTitle', 18, 38, 'PAIR PRICED IN?', 3, true),
      fullText(2, 'pairCode', 65, 72, code, 4),
      fullText(3, 'pairCommand', 151, 48, instruction, 4),
      fullText(4, 'pairStatus', 224, 40, cleanLine(view.detail ?? 'Code refreshes automatically', 100), 2),
    ],
  }
}

export function connectingLayout(): Layout {
  return {
    key: 'connecting',
    containers: [
      fullText(1, 'connectTitle', 68, 48, 'PRICED IN?', 4, true),
      fullText(2, 'connectState', 140, 40, 'Connecting to server…', 2),
    ],
  }
}

export function setupLayout(presets: readonly Preset[]): Layout {
  const items = [...presets.slice(0, 19).map((preset) => cleanLine(preset.label, 59)), 'Speak a topic']
  return {
    key: `setup:${items.join('|')}`,
    containers: [
      fullText(1, 'setupTitle', 8, 36, 'CHOOSE A SESSION', 4),
      {
        kind: 'list',
        id: 2,
        name: 'presetList',
        x: 8,
        y: 48,
        width: 560,
        height: 226,
        items,
        capture: true,
      },
    ],
  }
}

export interface ListeningView {
  topic: string
  elapsed: string
  micBar: string
  transcript: string
  detail?: string
}

export function listeningLayout(view: ListeningView): Layout {
  return {
    key: 'listening',
    containers: [
      fullText(1, 'listenHead', 10, 36, `${cleanLine(view.topic, 42)} · ${view.elapsed} · ${view.micBar}`, 2, true),
      fullText(2, 'transcript', 70, 86, cleanLine(view.transcript || 'Listening…', 150), 3),
      fullText(3, 'listenState', 204, 38, cleanLine(view.detail || 'waiting for a call…', 80), 4),
      fullText(4, 'listenHint', 252, 24, '2x tap to exit', 2),
    ],
  }
}

export interface CardView {
  call: CallCard
  index: number
  count: number
  topic: string
  remainingSeconds: number
  footer?: string
  paperSide: 'YES' | 'NO'
  newCallCount?: number
}

export function cardLayout(view: CardView): Layout {
  const { call } = view
  const snapshot = call.snapshot
  const remainingSeconds = Math.min(60, Math.max(0, Math.ceil(view.remainingSeconds)))
  const windowStatus = snapshot.final ? 'FINAL' : `${remainingSeconds}s`
  const time = new Date(call.saidAt).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const verdictColor = verdictTextColor(snapshot.verdict)
  const footer = view.footer ?? `HOLD: paper ${view.paperSide} $20 · 2x tap: log only`
  const related = call.related?.[0]
  const standardContainers = [
    fullText(
      1,
      'cardHeader',
      5,
      34,
      cleanLine(`● LIVE · ${cleanLine(view.topic, 22)} · ${time}  ${view.index + 1}/${view.count}${view.newCallCount ? ` · +${view.newCallCount} new` : ''}`, 59),
      2,
      true,
    ),
    fullText(2, 'cardQuote', 43, 58, quoteLines(call.quote), 3),
    fullText(3, 'cardMarket', 104, 48, cleanLine(`→ ${cleanLine(shortMarketLabel(call.market.question), 42)} YES ${formatNumber(snapshot.priceNow)}%`, 59), 4),
    fullText(4, 'cardStats', 156, 36, moveLine(snapshot, remainingSeconds), 2),
    fullText(5, 'cardVerdict', 199, 36, verdictLine(call, windowStatus), verdictColor),
    fullText(6, 'cardFooter', 244, 35, cleanLine(footer, 59), 2),
  ]
  return {
    key: 'card',
    containers: call.impact === undefined
      ? (related ? relatedCardContainers(standardContainers, related) : standardContainers)
      : impactCardContainers(view, time, windowStatus, footer),
    menu: [
      { id: 1, name: 'Share to group' },
      { id: 2, name: 'Paper NO' },
      { id: 3, name: 'Mute market' },
      { id: 4, name: 'End session' },
    ],
  }
}

interface LensImpact {
  kind: 'market' | 'asset'
  label: string
  impact: number
  snapshot: CallCard['snapshot']
}

function impactCardContainers(
  view: CardView,
  time: string,
  windowStatus: string,
  footer: string,
): TextSpec[] {
  const { call } = view
  const primary: LensImpact = {
    kind: 'market',
    label: shortMarketLabel(call.market.question),
    impact: call.impact!,
    snapshot: call.snapshot,
  }
  const further: LensImpact[] = [
    ...(call.impacts ?? []).map((line): LensImpact => ({
      kind: 'market',
      label: line.label,
      impact: line.impact,
      snapshot: line.snapshot,
    })),
    ...(call.related ?? []).flatMap((related): LensImpact[] => related.impact === undefined ? [] : [{
      kind: 'asset',
      label: related.label,
      impact: related.impact,
      snapshot: related.snapshot,
    }]),
  ].sort((left, right) => Math.abs(right.impact) - Math.abs(left.impact)).slice(0, 2)
  const lines = [primary, ...further]
  return [
    fullText(
      1,
      'cardHeader',
      4,
      29,
      cleanLine(`● LIVE · ${cleanLine(view.topic, 22)} · ${time}  ${view.index + 1}/${view.count}${view.newCallCount ? ` · +${view.newCallCount} new` : ''}`, 59),
      2,
      true,
    ),
    // Two quote lines need ~60 px (the 46 px box clipped line 2 under the verdict in the simulator).
    fullText(2, 'cardQuote', 33, 62, quoteLines(call.quote), 3),
    fullText(3, 'cardVerdict', 97, 30, verdictLine(call, windowStatus), verdictTextColor(call.snapshot.verdict)),
    ...lines.map((line, index) => fullText(
      4 + index,
      `cardImpact${index}`,
      131 + index * 36,
      30,
      impactLensLine(line),
      index === 0 ? 4 : verdictTextColor(line.snapshot.verdict),
    )),
    fullText(7, 'cardFooter', 244, 35, cleanLine(footer, 59), 2),
  ]
}

export function impactLensLine(line: LensImpact): string {
  const impact = `${line.impact >= 0 ? '+' : ''}${line.impact.toFixed(1)}`
  const verdict = lineVerdict(line.snapshot.verdict)
  const movement = line.kind === 'asset'
    ? `${line.snapshot.movePts >= 0 ? '+' : ''}${(line.snapshot.movePts / 100).toFixed(1)}%`
    : `${line.snapshot.movePts >= 0 ? '+' : ''}${formatNumber(line.snapshot.movePts)}`
  const detail = line.kind === 'asset'
    ? `${impact} ${movement} ${verdict}`
    : `${impact} YES ${formatNumber(line.snapshot.priceNow)}% ${movement} ${verdict}`
  const labelRoom = Math.max(8, 59 - 2 - detail.length - 1)
  return cleanLine(`→ ${truncate(line.label, labelRoom)} ${detail}`, 59)
}

function lineVerdict(verdict: Verdict): string {
  if (verdict === 'AGAINST') return 'AGAINST'
  if (verdict === 'ILLIQUID') return 'THIN'
  if (verdict === 'UNPRICED') return 'NOT YET'
  return 'MOVED'
}

function relatedCardContainers(standard: TextSpec[], related: RelatedVerdict): TextSpec[] {
  return [
    { ...standard[0]! },
    { ...standard[1]!, y: 39, height: 52 },
    { ...standard[2]!, y: 94, height: 40 },
    { ...standard[3]!, y: 137, height: 31 },
    fullText(7, 'cardRelated', 171, 30, relatedLine(related), relationTextColor(related.relation)),
    { ...standard[4]!, y: 204, height: 31, color: 4 },
    { ...standard[5]!, y: 244, height: 35 },
  ]
}

export function relatedLine(related: RelatedVerdict): string {
  const movePercent = related.snapshot.movePts / 100
  const move = `${movePercent >= 0 ? '+' : ''}${movePercent.toFixed(2)}%`
  const price = new Intl.NumberFormat('en-US', { maximumFractionDigits: related.priceNow >= 1000 ? 0 : 2 }).format(related.priceNow)
  return cleanLine(`${related.label} ${price} · ${move} ▶ ${related.relation}`, 59)
}

export function moveLine(snapshot: CallCard['snapshot'], remainingSeconds: number): string {
  const move = `${snapshot.movePts >= 0 ? '+' : ''}${formatNumber(snapshot.movePts)} pts`
  const wiggle = `±${formatNumber(snapshot.noisePts)}`
  if (Math.abs(snapshot.movePts) <= snapshot.noisePts) {
    return truncate(`${move} · within normal wiggle ${wiggle}`, 59)
  }
  const elapsedSeconds = Math.max(0, 60 - Math.min(60, Math.ceil(remainingSeconds)))
  const timing = elapsedSeconds === 0 ? ' just now' : ` in ${elapsedSeconds}s`
  return truncate(`${move}${timing} · normal wiggle ${wiggle}`, 59)
}

/**
 * "▶ MOVED AGAINST · OFFICIAL federalreserve.gov · DISPUTED". The lens font has no
 * ✓ / ↪ / ⚠ glyphs (checked in the simulator), so tiers are words here; Telegram keeps the marks.
 * The source says how well the *claim* is sourced; the verdict is always computed from venue prices.
 */
export function verdictLine(call: CallCard, windowStatus: string): string {
  const disputed = call.market.resolution?.status === 'disputed' ? ' · DISPUTED' : ''
  const tail = `   ${windowStatus}`
  const head = `▶ ${verdictLabel(call.snapshot.verdict)} · `
  const room = Math.max(8, 59 - head.length - disputed.length - tail.length)
  return `${head}${truncate(lensSourceBadge(call.claimSource), room)}${disputed}${tail}`
}

export function lensSourceBadge(source: ClaimSource | undefined): string {
  if (!source || source.tier === 'UNCONFIRMED') return 'unconfirmed'
  const label = cleanLine(source.label.replace(/ \(official\)$/u, ''), 32)
  return source.tier === 'OFFICIAL' ? `OFFICIAL ${label}` : `via ${label}`
}

const VERDICT_LABELS: Record<Verdict, string> = {
  UNPRICED: 'NOT MOVED YET',
  PARTLY: 'PARTLY MOVED',
  PRICED_IN: 'ALREADY MOVED',
  AGAINST: 'MOVED AGAINST',
  ILLIQUID: 'THIN MARKET',
}

export function verdictLabel(verdict: Verdict): string {
  return VERDICT_LABELS[verdict]
}

export function relationTextColor(relation: CrossVenueRelation): TextColor {
  return relation === 'LAGS' || relation === 'DIVERGES' ? 3 : 2
}

export function verdictTextColor(verdict: Verdict): TextColor {
  if (verdict === 'UNPRICED' || verdict === 'AGAINST') return 4
  if (verdict === 'PRICED_IN') return 2
  return 3
}

export function holdFooter(elapsedMs: number, confirming = false): string {
  const filled = Math.min(8, Math.max(0, Math.floor(elapsedMs / 100)))
  const instruction = confirming ? 'hold to CONFIRM' : 'HOLD'
  return `${instruction} ${'━'.repeat(filled)}${'─'.repeat(8 - filled)}`
}

function quoteLines(quote: string): string {
  const content = `"${cleanLine(quote, 112)}"`
  if (Array.from(content).length <= 59) return content
  const characters = Array.from(content)
  // Break at the last space that fits so words are never split across the two lens lines.
  const lastSpace = characters.slice(0, 60).lastIndexOf(' ')
  const cut = lastSpace > 20 ? lastSpace : 59
  const first = characters.slice(0, cut).join('')
  const rest = characters.slice(cut).join('').trimStart()
  return `${first}\n${truncate(rest, 59)}`
}

/** Wrap at word boundaries to <= 59 chars (hard-wrapping split words like "main / tain" on the lens). */
function wrapLensLines(value: string): string {
  return value.split('\n').flatMap((line) => {
    if (line.length === 0) return ['']
    const lines: string[] = []
    let current = ''
    for (const word of line.split(' ')) {
      const candidate = current ? `${current} ${word}` : word
      if (Array.from(candidate).length <= 59) {
        current = candidate
        continue
      }
      if (current) lines.push(current)
      // A single word longer than a line is the only case that still hard-breaks.
      let rest = Array.from(word)
      while (rest.length > 59) {
        lines.push(rest.slice(0, 59).join(''))
        rest = rest.slice(59)
      }
      current = rest.join('')
    }
    if (current) lines.push(current)
    return lines
  }).join('\n')
}

/**
 * Lens-sized market name: "Will the Fed increase interest rates by 25 bps after the July 2026
 * meeting?" -> "Fed hike 25 bps · Jul 2026". Generic rules only; unknown wording passes through.
 */
export function shortMarketLabel(question: string): string {
  return question
    .replace(/^Will (the )?/i, '')
    .replace(/\?$/, '')
    .replace(/\bincrease interest rates by\b/i, 'hike')
    .replace(/\bdecrease interest rates by\b/i, 'cut')
    .replace(/\bthere be no change in Fed interest rates\b/i, 'Fed hold')
    .replace(/\s*after the (\w+) (\d{4}) meeting/i, (_match, month: string, year: string) => ` · ${month.slice(0, 3)} ${year}`)
    .replace(/\s+/g, ' ')
    .trim()
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? value.toFixed(1) : String(Math.round(value * 10) / 10)
}
