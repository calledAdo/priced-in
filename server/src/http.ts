import { randomInt } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Config } from './config.js'
import { config } from './config.js'
import type { CallEvidence } from './evidence/types.js'

export const SERVER_VERSION = '0.1.0'
const PAIR_CODE_TTL_MS = 10 * 60_000

export interface PairCodePersistence {
  createPairCode(record: { code: string; deviceToken: string; expiresAt: number }): void
  isPairCodeValid(code: string, now: number): boolean
}

export interface EvidencePersistence {
  getEvidence(callId: string): CallEvidence | undefined
}

export class PairCodeStore {
  readonly #codes = new Map<string, { deviceToken: string; expiresAt: number }>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly generate: () => number = () => randomInt(100_000, 1_000_000),
    private readonly persistence?: PairCodePersistence,
  ) {}

  create(deviceToken = 'unclaimed-device'): string {
    this.#deleteExpired()
    let code: string
    do {
      code = String(this.generate()).padStart(6, '0')
    } while (this.isValid(code))
    const expiresAt = this.now() + PAIR_CODE_TTL_MS
    this.#codes.set(code, { deviceToken, expiresAt })
    this.persistence?.createPairCode({ code, deviceToken, expiresAt })
    return code
  }

  expiresAt(code: string): number | undefined {
    return this.#codes.get(code)?.expiresAt
  }

  isValid(code: string): boolean {
    this.#deleteExpired()
    const now = this.now()
    if (this.persistence) return this.persistence.isPairCodeValid(code, now)
    return (this.#codes.get(code)?.expiresAt ?? 0) > now
  }

  #deleteExpired(): void {
    const now = this.now()
    for (const [code, record] of this.#codes) {
      if (record.expiresAt <= now) this.#codes.delete(code)
    }
  }
}

export function createHttpApp(
  appConfig: Config = config,
  pairCodes = new PairCodeStore(),
  evidence?: EvidencePersistence,
  /** The real Telegram bot username (from getMe), so the lens never shows a hardcoded name. */
  botUsername: () => string | undefined = () => undefined,
): Hono {
  const app = new Hono()
  const extraOrigins = (appConfig.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)
  const anyOrigin = extraOrigins.includes('*')
  const allowedOrigins = new Set([appConfig.PUBLIC_ORIGIN, 'http://localhost:5174', 'http://127.0.0.1:5174', ...extraOrigins])
  app.use(
    '/api/*',
    cors({
      origin: (origin) => (anyOrigin || allowedOrigins.has(origin) ? origin : ''),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
    }),
  )
  app.get('/api/health', (context) =>
    context.json({ ok: true, demo: appConfig.DEMO, version: SERVER_VERSION }),
  )
  app.post('/api/pair', async (context) => {
    const body = await readOptionalJson(context.req.raw)
    const deviceToken =
      isRecord(body) && typeof body.deviceToken === 'string' && body.deviceToken.length >= 8
        ? body.deviceToken
        : undefined
    if (!deviceToken) return context.json({ error: 'deviceToken must be at least 8 characters' }, 400)
    const code = pairCodes.create(deviceToken)
    const bot = botUsername()
    return context.json({ code, expiresAt: pairCodes.expiresAt(code), ...(bot ? { botUsername: bot } : {}) })
  })
  app.get('/calls/:id/evidence', (context) => {
    const stored = evidence?.getEvidence(context.req.param('id'))
    return stored ? context.json(stored) : context.json({ error: 'Call evidence not found' }, 404)
  })
  return app
}

async function readOptionalJson(request: Request): Promise<unknown> {
  if (!request.headers.get('content-type')?.includes('application/json')) return undefined
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
