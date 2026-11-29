import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Preset } from '@pricedin/shared'

export const LIVE_PRESETS: readonly Preset[] = Object.freeze([
  { presetId: 'open', label: 'Anything (auto-match)', mode: 'live' },
  { presetId: 'fed', label: 'Fed / FOMC', mode: 'live' },
  { presetId: 'btc', label: 'Crypto: Bitcoin', mode: 'live' },
  { presetId: 'match', label: 'Live match (say teams)', mode: 'live' },
])

const DEFAULT_REPLAY_DIR = fileURLToPath(new URL('../../../replay', import.meta.url))

export async function loadPresets(replayDir = DEFAULT_REPLAY_DIR, replayFirst = false): Promise<Preset[]> {
  let entries
  try {
    entries = await readdir(replayDir, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return [...LIVE_PRESETS]
    throw error
  }

  const replayPresets: Preset[] = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue
    try {
      const raw = await readFile(`${replayDir}/${entry.name}/meta.json`, 'utf8')
      const meta: unknown = JSON.parse(raw)
      if (!isRecord(meta)) continue
      const label = typeof meta.label === 'string' ? meta.label : typeof meta.title === 'string' ? meta.title : entry.name
      replayPresets.push({ presetId: entry.name, label, mode: 'replay' })
    } catch (error) {
      if (!isMissing(error) && !(error instanceof SyntaxError)) throw error
    }
  }
  return replayFirst
    ? [...replayPresets.reverse(), ...LIVE_PRESETS]
    : [...LIVE_PRESETS, ...replayPresets]
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
