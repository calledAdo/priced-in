import { CallStore } from '../server/src/calls/store.js'
import { CLOB_HISTORY_URL, verifyEvidence } from '../server/src/evidence/index.js'

const args = process.argv.slice(2)
const refetch = args.includes('--refetch')
const callId = args.find((arg) => !arg.startsWith('--'))
if (!callId) {
  console.error('Usage: npm run verify-call -- <callId> [--refetch]')
  process.exitCode = 2
} else {
  const store = new CallStore()
  try {
    const evidence = store.getEvidence(callId)
    if (!evidence) {
      console.error(`No evidence found for call ${callId}`)
      process.exitCode = 1
    } else {
      const verification = verifyEvidence(evidence)
      const output: Record<string, unknown> = {
        callId,
        matches: verification.matches,
        stored: verification.stored,
        recomputed: verification.recomputed,
        points: evidence.primary.points.length,
        source: evidence.primary.source,
      }
      if (refetch) output.refetch = await refetchComparison(evidence.primary)
      console.log(JSON.stringify(output, null, 2))
      if (!verification.matches) process.exitCode = 1
    }
  } finally {
    store.close()
  }
}

async function refetchComparison(primary: {
  source: { url: string; params: Record<string, unknown> }
  points: Array<{ t: number; mid: number }>
}): Promise<Record<string, unknown>> {
  if (primary.source.url !== CLOB_HISTORY_URL) {
    return { available: false, reason: 'Evidence was captured from a live WebSocket, not prices-history' }
  }
  const url = new URL(primary.source.url)
  for (const [key, value] of Object.entries(primary.source.params)) {
    if (typeof value === 'string' || typeof value === 'number') url.searchParams.set(key, String(value))
  }
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Evidence refetch failed with HTTP ${response.status}`)
  const payload: unknown = await response.json()
  if (!isRecord(payload) || !Array.isArray(payload.history)) {
    throw new Error('Evidence refetch returned an unexpected response shape')
  }
  const fetched = new Map<number, number>()
  for (const item of payload.history) {
    if (!isRecord(item)) continue
    const t = numeric(item.t)
    const probability = numeric(item.p)
    if (t !== undefined && probability !== undefined) {
      fetched.set(t < 1_000_000_000_000 ? t * 1_000 : t, probability * 100)
    }
  }
  const differences = primary.points.flatMap((point) => {
    const fresh = fetched.get(point.t)
    return fresh === undefined || Math.abs(fresh - point.mid) > 0.0001
      ? [{ t: point.t, stored: point.mid, refetched: fresh ?? null }]
      : []
  })
  return {
    available: true,
    endpoint: url.toString(),
    fetchedPoints: fetched.size,
    comparedPoints: primary.points.length,
    differences: differences.length,
    sample: differences.slice(0, 10),
  }
}

function numeric(value: unknown): number | undefined {
  const result = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(result) ? result : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
