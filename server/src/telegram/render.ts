import { resolutionFlag, sourceBadge, type CallCard } from '@pricedin/shared'
import { escapeHtml } from './bot.js'

export function renderSource(call: CallCard): string {
  const source = call.claimSource
  const badge = escapeHtml(sourceBadge(source))
  const link = source?.url
    ? ` · <a href="${escapeHtml(source.url)}">${source.tier === 'OFFICIAL' ? 'document' : 'original'}</a>`
    : ''
  const detail = source?.detail ? ` · ${escapeHtml(truncate(source.detail, 100))}` : ''
  return `source: <b>${badge}</b>${detail}${link}`
}

export function renderResolution(call: CallCard): string | undefined {
  const resolution = call.market.resolution
  if (!resolution) return undefined
  const flag = resolutionFlag(resolution)
  return `decided by: ${escapeHtml(resolution.decidedBy)}${flag ? ` · <b>${escapeHtml(flag)}</b>` : ''}`
}

function truncate(value: string, maxLength: number): string {
  const characters = Array.from(value)
  return characters.length <= maxLength
    ? value
    : `${characters.slice(0, maxLength - 1).join('')}…`
}
