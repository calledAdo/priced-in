import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  CallCard,
  ClaimSource,
  raiseClaimSource,
  type CallAction,
  type CallCard as CallCardType,
  type ClaimSource as ClaimSourceType,
  type ImpactLine,
  type RelatedVerdict,
  type VerdictSnapshot,
} from '@pricedin/shared'
import type { CallEvidence } from '../evidence/types.js'

interface SincePostMove {
  horizon: '60s' | '5m' | '1h'
  movePts: number
  z: number
}

// PRICEDIN_DB_PATH lets a demo recording or test run use its own database (e.g. a fresh paper
// ledger, so the daily paper limit used up by live testing does not appear on camera).
const DEFAULT_DATABASE_PATH =
  process.env.PRICEDIN_DB_PATH || fileURLToPath(new URL('../../data/pricedin.db', import.meta.url))

export interface StoredAction {
  callId: string
  idempotencyKey: string
  action: CallAction
  status: 'ok' | 'rejected'
  detail: string
}

export interface PaperPositionInput {
  side: 'YES' | 'NO'
  stakeUsd: number
  entryPricePts: number
  shares: number
}

export interface ActionInput extends StoredAction {
  createdAt: number
  deviceToken?: string
  position?: PaperPositionInput
}

export interface RecordActionResult {
  inserted: boolean
  action: StoredAction
}

export interface PairCodeRecord {
  code: string
  deviceToken: string
  expiresAt: number
}

export interface TelegramChat {
  chatId: string
  deviceToken: string
  label: string
  mutedWords: string
  active: boolean
}

export interface TelegramMessageRecord {
  callId: string
  chatId: string
  messageId: number
}

export interface DailyPaperPosition {
  yesTokenId: string
  side: 'YES' | 'NO'
  stakeUsd: number
  entryPricePts: number
  shares: number
}

export type TelegramStance = 'called' | 'skip'

export interface TelegramStanceRecord {
  callId: string
  chatId: string
  userId: string
  displayName: string
  stance: TelegramStance
}

export type RescoreJobKind = 'five_min' | 'one_hour' | 'resolution'
export type RescoreJobStatus = 'pending' | 'complete'

export interface RescoreJob {
  callId: string
  kind: RescoreJobKind
  dueAt: number
  status: RescoreJobStatus
  attempts: number
}

export type ScoreStatus = 'calledIt' | 'disciplined' | 'wrong' | 'missed'

export interface RescoreResult {
  callId: string
  kind: RescoreJobKind
  evaluatedAt: number
  pricePts: number
  movePts: number
  noisePts: number
  marketClosed: boolean
}

export interface ScoreRecord {
  callId: string
  chatId: string
  actorId: string
  displayName: string
  status: ScoreStatus
  points: number
  movePts: number
  horizon: RescoreJobKind
  createdAt: number
}

export interface LeaderboardEntry {
  displayName: string
  points: number
  calls: number
  hits: number
}

export interface WatchedTelegramGroup {
  chatId: string
  title: string
  enabled: boolean
  watchedBy: string
  watchedAt: number
}

export type GroupSourceClassification = 'early' | 'stale' | 'wrong' | 'flat'

export interface GroupCallInput {
  callId: string
  chatId: string
  sourceMessageId: number
  senderId: string
  senderDisplayName: string
  messageText: string
  postedAt: number
  beforeWindowStart: number
  originalPostedAt?: number
  initialVerdict: VerdictSnapshot['verdict']
  claimSource: ClaimSourceType
}

export interface GroupCallRecord extends Omit<GroupCallInput, 'claimSource'> {
  claimSource?: ClaimSourceType
  replyMessageId?: number
  classification?: GroupSourceClassification
  sincePost: SincePostMove[]
  rescoreLines: string[]
}

export interface GroupSourceEntry {
  displayName: string
  early: number
  stale: number
  wrong: number
  flat: number
  forwarded: number
  original: number
  score: number
}

export class CallStore {
  readonly #database: DatabaseSync

  constructor(path = DEFAULT_DATABASE_PATH) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.#database = new DatabaseSync(path)
    this.#database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    this.#createTables()
    this.#migrateTables()
  }

  saveCall(call: CallCardType): void {
    const existing = this.getCall(call.callId)
    const claimSource = raiseClaimSource(existing?.claimSource, call.claimSource)
    const persistedCall: CallCardType = claimSource
      ? { ...call, claimSource }
      : call
    this.#database
      .prepare(
        `INSERT INTO calls
           (call_id, session_id, market_id, yes_token_id, said_at, payload_json, claim_source_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id) DO UPDATE SET
           payload_json = excluded.payload_json,
           claim_source_json = excluded.claim_source_json`,
      )
      .run(
        persistedCall.callId,
        persistedCall.sessionId,
        persistedCall.market.marketId,
        persistedCall.market.yesTokenId,
        persistedCall.saidAt,
        JSON.stringify(persistedCall),
        claimSource ? JSON.stringify(claimSource) : null,
      )
  }

  updateCallSnapshot(
    callId: string,
    snapshot: VerdictSnapshot,
    updates: { related?: RelatedVerdict[]; impacts?: ImpactLine[] } = {},
  ): void {
    const call = this.getCall(callId)
    if (!call) return
    this.saveCall({
      ...call,
      snapshot,
      related: updates.related ?? call.related,
      impacts: updates.impacts ?? call.impacts,
    })
  }

  updateClaimSource(callId: string, claimSource: ClaimSourceType): ClaimSourceType | undefined {
    const call = this.getCall(callId)
    if (!call) return undefined
    const raisedCallSource = raiseClaimSource(call.claimSource, claimSource)
    const groupCall = this.getGroupCall(callId)
    const raisedGroupSource = raiseClaimSource(groupCall?.claimSource, claimSource)
    const evidence = this.getEvidence(callId)
    const raisedEvidenceSource = raiseClaimSource(evidence?.claimSource, claimSource)
    const callChanged = raisedCallSource !== call.claimSource
    const groupChanged = groupCall !== undefined && raisedGroupSource !== groupCall.claimSource
    const evidenceChanged = evidence !== undefined && raisedEvidenceSource !== evidence.claimSource
    if (!callChanged && !groupChanged && !evidenceChanged) return raisedCallSource

    this.#database.exec('BEGIN IMMEDIATE')
    try {
      if (callChanged && raisedCallSource) {
        const updated = { ...call, claimSource: raisedCallSource }
        this.#database
          .prepare(
            `UPDATE calls
             SET payload_json = ?, claim_source_json = ?
             WHERE call_id = ?`,
          )
          .run(JSON.stringify(updated), JSON.stringify(raisedCallSource), callId)
      }
      if (groupChanged && raisedGroupSource) {
        this.#database
          .prepare('UPDATE telegram_group_calls SET claim_source_json = ? WHERE call_id = ?')
          .run(JSON.stringify(raisedGroupSource), callId)
      }
      if (evidenceChanged && evidence && raisedEvidenceSource) {
        this.#database
          .prepare('UPDATE call_evidence SET json = ? WHERE call_id = ?')
          .run(JSON.stringify({ ...evidence, claimSource: raisedEvidenceSource }), callId)
      }
      this.#database.exec('COMMIT')
      return raisedCallSource
    } catch (error) {
      this.#database.exec('ROLLBACK')
      throw error
    }
  }

  saveEvidence(evidence: CallEvidence): void {
    this.#database
      .prepare(
        `INSERT INTO call_evidence (call_id, json, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(call_id) DO UPDATE SET
           json = excluded.json,
           created_at = excluded.created_at`,
      )
      .run(evidence.callId, JSON.stringify(evidence), evidence.computedAt)
  }

  getEvidence(callId: string): CallEvidence | undefined {
    const row = this.#database.prepare('SELECT json FROM call_evidence WHERE call_id = ?').get(callId)
    if (!row || typeof row.json !== 'string') return undefined
    const parsed: unknown = JSON.parse(row.json)
    if (!isCallEvidence(parsed) || parsed.callId !== callId) {
      throw new Error(`Stored evidence ${callId} is invalid`)
    }
    return parsed
  }

  listRecentCalls(limit = 10): CallCardType[] {
    const rows = this.#database
      .prepare('SELECT payload_json FROM calls ORDER BY said_at DESC LIMIT ?')
      .all(limit)
    return rows.map((row) => {
      if (typeof row.payload_json !== 'string') throw new Error('Stored call payload is invalid')
      const parsed = CallCard.safeParse(JSON.parse(row.payload_json))
      if (!parsed.success) throw new Error('Stored call payload is invalid')
      return parsed.data
    })
  }

  getCall(callId: string): CallCardType | undefined {
    const row = this.#database.prepare('SELECT payload_json FROM calls WHERE call_id = ?').get(callId)
    if (!row || typeof row.payload_json !== 'string') return undefined
    const parsed = CallCard.safeParse(JSON.parse(row.payload_json))
    if (!parsed.success) throw new Error(`Stored call ${callId} is invalid`)
    return parsed.data
  }

  getAction(idempotencyKey: string): StoredAction | undefined {
    const row = this.#database
      .prepare(
        `SELECT call_id, idempotency_key, action, status, detail
         FROM actions WHERE idempotency_key = ?`,
      )
      .get(idempotencyKey)
    if (row) return actionFromRow(row)
    const shareRow = this.#database
      .prepare(
        `SELECT call_id, idempotency_key, 'share' AS action, status, detail
         FROM share_actions WHERE idempotency_key = ?`,
      )
      .get(idempotencyKey)
    return shareRow ? actionFromRow(shareRow) : undefined
  }

  latestSuccessfulPaperDetail(callId: string): string | undefined {
    const row = this.#database
      .prepare(
        `SELECT detail FROM actions
         WHERE call_id = ? AND status = 'ok' AND action IN ('paper_yes', 'paper_no')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(callId)
    return typeof row?.detail === 'string' ? row.detail : undefined
  }

  recordAction(input: ActionInput): RecordActionResult {
    if (input.action === 'share') return this.recordShareAction(input)
    this.#database.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getAction(input.idempotencyKey)
      if (existing) {
        this.#database.exec('COMMIT')
        return { inserted: false, action: existing }
      }

      this.#database
        .prepare(
          `INSERT INTO actions
             (idempotency_key, call_id, action, status, detail, created_at, device_token)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.idempotencyKey,
          input.callId,
          input.action,
          input.status,
          input.detail,
          input.createdAt,
          input.deviceToken ?? null,
        )

      if (input.position) {
        this.#database
          .prepare(
            `INSERT INTO paper_positions
               (idempotency_key, call_id, side, stake_usd, entry_price_pts, shares, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.idempotencyKey,
            input.callId,
            input.position.side,
            input.position.stakeUsd,
            input.position.entryPricePts,
            input.position.shares,
            input.createdAt,
          )
      }
      this.#database.exec('COMMIT')
      return { inserted: true, action: input }
    } catch (error) {
      this.#database.exec('ROLLBACK')
      throw error
    }
  }

  paperPositionCount(): number {
    const row = this.#database.prepare('SELECT COUNT(*) AS count FROM paper_positions').get()
    return typeof row?.count === 'number' ? row.count : 0
  }

  dailyPaperStakeUsd(deviceToken: string, utcDayStart: number, utcDayEnd: number): number {
    const row = this.#database
      .prepare(
        `SELECT COALESCE(SUM(p.stake_usd), 0) AS total
         FROM paper_positions p
         JOIN actions a ON a.idempotency_key = p.idempotency_key
         WHERE a.device_token = ? AND p.created_at >= ? AND p.created_at < ?`,
      )
      .get(deviceToken, utcDayStart, utcDayEnd)
    return typeof row?.total === 'number' ? row.total : 0
  }

  listDailyPaperPositions(
    deviceToken: string,
    utcDayStart: number,
    utcDayEnd: number,
  ): DailyPaperPosition[] {
    return this.#database
      .prepare(
        `SELECT c.yes_token_id, p.side, p.stake_usd, p.entry_price_pts, p.shares
         FROM paper_positions p
         JOIN actions a ON a.idempotency_key = p.idempotency_key
         JOIN calls c ON c.call_id = p.call_id
         WHERE a.device_token = ? AND p.created_at >= ? AND p.created_at < ?`,
      )
      .all(deviceToken, utcDayStart, utcDayEnd)
      .map(dailyPaperPositionFromRow)
  }

  hasSuccessfulShare(callId: string): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 AS shared FROM share_actions
         WHERE call_id = ? AND status = 'ok' LIMIT 1`,
      )
      .get(callId)
    return row?.shared === 1
  }

  countSuccessfulSharesSince(deviceToken: string, since: number): number {
    const row = this.#database
      .prepare(
        `SELECT COUNT(*) AS count FROM share_actions
         WHERE device_token = ? AND status = 'ok' AND created_at >= ?`,
      )
      .get(deviceToken, since)
    return typeof row?.count === 'number' ? row.count : 0
  }

  recordShareAction(input: ActionInput): RecordActionResult {
    if (input.action !== 'share') throw new Error('Share action expected')
    this.#database.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.getAction(input.idempotencyKey)
      if (existing) {
        this.#database.exec('COMMIT')
        return { inserted: false, action: existing }
      }
      this.#database
        .prepare(
          `INSERT INTO share_actions
             (idempotency_key, call_id, status, detail, created_at, device_token)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.idempotencyKey,
          input.callId,
          input.status,
          input.detail,
          input.createdAt,
          input.deviceToken ?? null,
        )
      this.#database.exec('COMMIT')
      return { inserted: true, action: input }
    } catch (error) {
      this.#database.exec('ROLLBACK')
      throw error
    }
  }

  createPairCode(record: PairCodeRecord): void {
    this.#database
      .prepare(
        `INSERT INTO pair_codes (code, device_token, expires_at, consumed_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(code) DO UPDATE SET
           device_token = excluded.device_token,
           expires_at = excluded.expires_at,
           consumed_at = NULL`,
      )
      .run(record.code, record.deviceToken, record.expiresAt)
  }

  isPairCodeValid(code: string, now: number): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 AS valid FROM pair_codes
         WHERE code = ? AND consumed_at IS NULL AND expires_at > ?`,
      )
      .get(code, now)
    return row?.valid === 1
  }

  consumePairCode(
    code: string,
    chat: { chatId: string; label: string },
    now: number,
  ): TelegramChat | undefined {
    this.#database.exec('BEGIN IMMEDIATE')
    try {
      const row = this.#database
        .prepare(
          `SELECT device_token FROM pair_codes
           WHERE code = ? AND consumed_at IS NULL AND expires_at > ?`,
        )
        .get(code, now)
      if (!row || typeof row.device_token !== 'string') {
        this.#database.exec('COMMIT')
        return undefined
      }
      this.#database
        .prepare('UPDATE pair_codes SET consumed_at = ? WHERE code = ?')
        .run(now, code)
      this.#database
        .prepare(
          `INSERT INTO telegram_chats
             (chat_id, device_token, label, muted_words, active, paired_at)
           VALUES (?, ?, ?, '', 1, ?)
           ON CONFLICT(chat_id) DO UPDATE SET
             device_token = excluded.device_token,
             label = excluded.label,
             active = 1,
             paired_at = excluded.paired_at`,
        )
        .run(chat.chatId, row.device_token, chat.label, now)
      this.#database.exec('COMMIT')
      return {
        chatId: chat.chatId,
        deviceToken: row.device_token,
        label: chat.label,
        mutedWords: '',
        active: true,
      }
    } catch (error) {
      this.#database.exec('ROLLBACK')
      throw error
    }
  }

  isDevicePaired(deviceToken: string): boolean {
    const row = this.#database
      .prepare('SELECT 1 AS paired FROM telegram_chats WHERE device_token = ? AND active = 1 LIMIT 1')
      .get(deviceToken)
    return row?.paired === 1
  }

  listActiveTelegramChats(): TelegramChat[] {
    return this.#database
      .prepare(
        `SELECT chat_id, device_token, label, muted_words, active
         FROM telegram_chats WHERE active = 1 ORDER BY paired_at`,
      )
      .all()
      .map(telegramChatFromRow)
  }

  getTelegramChat(chatId: string): TelegramChat | undefined {
    const row = this.#database
      .prepare(
        `SELECT chat_id, device_token, label, muted_words, active
         FROM telegram_chats WHERE chat_id = ?`,
      )
      .get(chatId)
    return row ? telegramChatFromRow(row) : undefined
  }

  getActiveTelegramChatForDevice(deviceToken: string): TelegramChat | undefined {
    const row = this.#database
      .prepare(
        `SELECT chat_id, device_token, label, muted_words, active
         FROM telegram_chats
         WHERE device_token = ? AND active = 1
         ORDER BY paired_at LIMIT 1`,
      )
      .get(deviceToken)
    return row ? telegramChatFromRow(row) : undefined
  }

  setTelegramMutedWords(chatId: string, mutedWords: string): void {
    this.#database
      .prepare('UPDATE telegram_chats SET muted_words = ? WHERE chat_id = ?')
      .run(mutedWords, chatId)
  }

  deactivateTelegramChat(chatId: string): void {
    this.#database.prepare('UPDATE telegram_chats SET active = 0 WHERE chat_id = ?').run(chatId)
  }

  saveTelegramMessage(record: TelegramMessageRecord): void {
    this.#database
      .prepare(
        `INSERT INTO telegram_messages (call_id, chat_id, message_id)
         VALUES (?, ?, ?)
         ON CONFLICT(call_id, chat_id) DO UPDATE SET message_id = excluded.message_id`,
      )
      .run(record.callId, record.chatId, record.messageId)
  }

  listTelegramMessages(callId: string): TelegramMessageRecord[] {
    return this.#database
      .prepare(
        `SELECT call_id, chat_id, message_id FROM telegram_messages WHERE call_id = ?`,
      )
      .all(callId)
      .map((row) => {
        if (
          typeof row.call_id !== 'string' ||
          typeof row.chat_id !== 'string' ||
          typeof row.message_id !== 'number'
        ) {
          throw new Error('Stored Telegram message is invalid')
        }
        return { callId: row.call_id, chatId: row.chat_id, messageId: row.message_id }
      })
  }

  saveTelegramStance(record: TelegramStanceRecord, createdAt: number): void {
    this.#database
      .prepare(
        `INSERT INTO telegram_stances
           (call_id, chat_id, user_id, display_name, stance, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, chat_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           stance = excluded.stance,
           created_at = excluded.created_at`,
      )
      .run(
        record.callId,
        record.chatId,
        record.userId,
        record.displayName,
        record.stance,
        createdAt,
      )
  }

  listTelegramStances(callId: string, chatId: string): TelegramStanceRecord[] {
    return this.#database
      .prepare(
        `SELECT call_id, chat_id, user_id, display_name, stance
         FROM telegram_stances WHERE call_id = ? AND chat_id = ?`,
      )
      .all(callId, chatId)
      .map((row) => {
        if (
          typeof row.call_id !== 'string' ||
          typeof row.chat_id !== 'string' ||
          typeof row.user_id !== 'string' ||
          typeof row.display_name !== 'string' ||
          (row.stance !== 'called' && row.stance !== 'skip')
        ) {
          throw new Error('Stored Telegram stance is invalid')
        }
        return {
          callId: row.call_id,
          chatId: row.chat_id,
          userId: row.user_id,
          displayName: row.display_name,
          stance: row.stance,
        }
      })
  }

  hasSuccessfulPaperAction(callId: string): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 AS acted FROM actions
         WHERE call_id = ? AND status = 'ok' AND action IN ('paper_yes', 'paper_no') LIMIT 1`,
      )
      .get(callId)
    return row?.acted === 1
  }

  hasSuccessfulSkipAction(callId: string): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1 AS skipped FROM actions
         WHERE call_id = ? AND status = 'ok' AND action IN ('log', 'dismiss') LIMIT 1`,
      )
      .get(callId)
    return row?.skipped === 1
  }

  upsertRescoreJob(job: Omit<RescoreJob, 'status' | 'attempts'>): void {
    this.#database
      .prepare(
        `INSERT INTO rescore_jobs (call_id, kind, due_at, status, attempts)
         VALUES (?, ?, ?, 'pending', 0)
         ON CONFLICT(call_id, kind) DO NOTHING`,
      )
      .run(job.callId, job.kind, job.dueAt)
  }

  listPendingRescoreJobs(): RescoreJob[] {
    return this.#database
      .prepare(
        `SELECT call_id, kind, due_at, status, attempts
         FROM rescore_jobs WHERE status = 'pending' ORDER BY due_at`,
      )
      .all()
      .map(rescoreJobFromRow)
  }

  completeRescoreJob(callId: string, kind: RescoreJobKind): void {
    this.#database
      .prepare(
        `UPDATE rescore_jobs SET status = 'complete' WHERE call_id = ? AND kind = ?`,
      )
      .run(callId, kind)
  }

  retryRescoreJob(callId: string, kind: RescoreJobKind, dueAt: number): void {
    this.#database
      .prepare(
        `UPDATE rescore_jobs
         SET due_at = ?, attempts = attempts + 1, status = 'pending'
         WHERE call_id = ? AND kind = ?`,
      )
      .run(dueAt, callId, kind)
  }

  saveRescoreResult(result: RescoreResult): void {
    this.#database
      .prepare(
        `INSERT INTO call_rescore_results
           (call_id, kind, evaluated_at, price_pts, move_pts, noise_pts, market_closed)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, kind) DO UPDATE SET
           evaluated_at = excluded.evaluated_at,
           price_pts = excluded.price_pts,
           move_pts = excluded.move_pts,
           noise_pts = excluded.noise_pts,
           market_closed = excluded.market_closed`,
      )
      .run(
        result.callId,
        result.kind,
        result.evaluatedAt,
        result.pricePts,
        result.movePts,
        result.noisePts,
        result.marketClosed ? 1 : 0,
      )
  }

  latestRescoreResult(callId: string): RescoreResult | undefined {
    const row = this.#database
      .prepare(
        `SELECT call_id, kind, evaluated_at, price_pts, move_pts, noise_pts, market_closed
         FROM call_rescore_results WHERE call_id = ?
         ORDER BY CASE kind WHEN 'resolution' THEN 2 WHEN 'one_hour' THEN 1 ELSE 0 END DESC
         LIMIT 1`,
      )
      .get(callId)
    return row ? rescoreResultFromRow(row) : undefined
  }

  saveScore(score: ScoreRecord): void {
    // Group-source attribution has its own early/stale/wrong/flat leaderboard.
    if (this.getGroupCall(score.callId)) return
    this.#database
      .prepare(
        `INSERT INTO telegram_scores
           (call_id, chat_id, actor_id, display_name, status, points, move_pts, horizon, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, chat_id, actor_id) DO UPDATE SET
           display_name = excluded.display_name,
           status = excluded.status,
           points = excluded.points,
           move_pts = excluded.move_pts,
           horizon = excluded.horizon,
           created_at = excluded.created_at
         WHERE telegram_scores.horizon != 'resolution' OR excluded.horizon = 'resolution'`,
      )
      .run(
        score.callId,
        score.chatId,
        score.actorId,
        score.displayName,
        score.status,
        score.points,
        score.movePts,
        score.horizon,
        score.createdAt,
      )
  }

  getScore(callId: string, chatId: string, actorId: string): ScoreRecord | undefined {
    const row = this.#database
      .prepare(
        `SELECT call_id, chat_id, actor_id, display_name, status, points, move_pts, horizon, created_at
         FROM telegram_scores WHERE call_id = ? AND chat_id = ? AND actor_id = ?`,
      )
      .get(callId, chatId, actorId)
    if (!row) return undefined
    if (
      typeof row.call_id !== 'string' ||
      typeof row.chat_id !== 'string' ||
      typeof row.actor_id !== 'string' ||
      typeof row.display_name !== 'string' ||
      !isScoreStatus(row.status) ||
      typeof row.points !== 'number' ||
      typeof row.move_pts !== 'number' ||
      !isRescoreJobKind(row.horizon) ||
      typeof row.created_at !== 'number'
    ) {
      throw new Error('Stored Telegram score is invalid')
    }
    return {
      callId: row.call_id,
      chatId: row.chat_id,
      actorId: row.actor_id,
      displayName: row.display_name,
      status: row.status,
      points: row.points,
      movePts: row.move_pts,
      horizon: row.horizon,
      createdAt: row.created_at,
    }
  }

  listLeaderboard(chatId: string): LeaderboardEntry[] {
    const rows = this.#database
      .prepare(
        `SELECT MAX(display_name) AS display_name,
                SUM(points) AS points,
                COUNT(*) AS calls,
                SUM(CASE WHEN status = 'calledIt' THEN 1 ELSE 0 END) AS hits
         FROM telegram_scores WHERE chat_id = ?
         GROUP BY actor_id
         ORDER BY points DESC, hits DESC, display_name ASC`,
      )
      .all(chatId)
    return rows.map((row) => {
      if (
        typeof row.display_name !== 'string' ||
        typeof row.points !== 'number' ||
        typeof row.calls !== 'number' ||
        typeof row.hits !== 'number'
      ) {
        throw new Error('Stored leaderboard row is invalid')
      }
      return {
        displayName: row.display_name,
        points: row.points,
        calls: row.calls,
        hits: row.hits,
      }
    })
  }

  setTelegramGroupWatched(input: {
    chatId: string
    title: string
    watchedBy: string
    watchedAt: number
  }): void {
    this.#database
      .prepare(
        `INSERT INTO telegram_watched_groups
           (chat_id, title, enabled, watched_by, watched_at)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           title = excluded.title,
           enabled = 1,
           watched_by = excluded.watched_by,
           watched_at = excluded.watched_at`,
      )
      .run(input.chatId, input.title, input.watchedBy, input.watchedAt)
  }

  setTelegramGroupUnwatched(chatId: string): void {
    this.#database
      .prepare('UPDATE telegram_watched_groups SET enabled = 0 WHERE chat_id = ?')
      .run(chatId)
  }

  getWatchedTelegramGroup(chatId: string): WatchedTelegramGroup | undefined {
    const row = this.#database
      .prepare(
        `SELECT chat_id, title, enabled, watched_by, watched_at
         FROM telegram_watched_groups WHERE chat_id = ?`,
      )
      .get(chatId)
    if (!row) return undefined
    if (
      typeof row.chat_id !== 'string' ||
      typeof row.title !== 'string' ||
      (row.enabled !== 0 && row.enabled !== 1) ||
      typeof row.watched_by !== 'string' ||
      typeof row.watched_at !== 'number'
    ) {
      throw new Error('Stored watched Telegram group is invalid')
    }
    return {
      chatId: row.chat_id,
      title: row.title,
      enabled: row.enabled === 1,
      watchedBy: row.watched_by,
      watchedAt: row.watched_at,
    }
  }

  isTelegramGroupWatched(chatId: string): boolean {
    return this.getWatchedTelegramGroup(chatId)?.enabled === true
  }

  saveGroupCall(input: GroupCallInput): void {
    this.#database
      .prepare(
        `INSERT INTO telegram_group_calls
           (call_id, chat_id, source_message_id, reply_message_id, sender_id,
            sender_display_name, message_text, posted_at, before_window_start, original_posted_at,
            initial_verdict, claim_source_json, classification, since_post_json, rescore_lines_json)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '[]', '[]')`,
      )
      .run(
        input.callId,
        input.chatId,
        input.sourceMessageId,
        input.senderId,
        input.senderDisplayName,
        input.messageText,
        input.postedAt,
        input.beforeWindowStart,
        input.originalPostedAt ?? null,
        input.initialVerdict,
        JSON.stringify(input.claimSource),
      )
  }

  setGroupCallReplyMessage(callId: string, replyMessageId: number): void {
    this.#database
      .prepare('UPDATE telegram_group_calls SET reply_message_id = ? WHERE call_id = ?')
      .run(replyMessageId, callId)
  }

  getGroupCall(callId: string): GroupCallRecord | undefined {
    const row = this.#database
      .prepare(
        `SELECT call_id, chat_id, source_message_id, reply_message_id, sender_id,
                sender_display_name, message_text, posted_at, before_window_start, original_posted_at,
                initial_verdict, claim_source_json, classification, since_post_json, rescore_lines_json
         FROM telegram_group_calls WHERE call_id = ?`,
      )
      .get(callId)
    return row ? groupCallFromRow(row) : undefined
  }

  appendGroupCallRescoreLine(callId: string, line: string): string[] {
    const record = this.getGroupCall(callId)
    if (!record) return []
    const lines = [...record.rescoreLines, line].slice(-3)
    this.#database
      .prepare('UPDATE telegram_group_calls SET rescore_lines_json = ? WHERE call_id = ?')
      .run(JSON.stringify(lines), callId)
    return lines
  }

  setGroupCallFollowUp(callId: string, followUp: SincePostMove): SincePostMove[] {
    const record = this.getGroupCall(callId)
    if (!record) return []
    const order = { '60s': 0, '5m': 1, '1h': 2 } as const
    const sincePost = [
      ...record.sincePost.filter((item) => item.horizon !== followUp.horizon),
      followUp,
    ].sort((left, right) => order[left.horizon] - order[right.horizon])
    this.#database
      .prepare('UPDATE telegram_group_calls SET since_post_json = ? WHERE call_id = ?')
      .run(JSON.stringify(sincePost), callId)
    return sincePost
  }

  setGroupCallClassification(callId: string, classification: GroupSourceClassification): void {
    this.#database
      .prepare('UPDATE telegram_group_calls SET classification = ? WHERE call_id = ?')
      .run(classification, callId)
  }

  saveGroupStance(input: {
    callId: string
    chatId: string
    userId: string
    displayName: string
    stance: TelegramStance
    createdAt: number
  }): void {
    this.#database
      .prepare(
        `INSERT INTO telegram_group_stances
           (call_id, chat_id, user_id, display_name, stance, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id, chat_id, user_id) DO UPDATE SET
           display_name = excluded.display_name,
           stance = excluded.stance,
           created_at = excluded.created_at`,
      )
      .run(
        input.callId,
        input.chatId,
        input.userId,
        input.displayName,
        input.stance,
        input.createdAt,
      )
  }

  listGroupSources(chatId: string, limit = 10): GroupSourceEntry[] {
    const rows = this.#database
      .prepare(
        `SELECT MAX(sender_display_name) AS display_name,
                SUM(CASE WHEN classification = 'early' THEN 1 ELSE 0 END) AS early,
                SUM(CASE WHEN classification = 'stale' THEN 1 ELSE 0 END) AS stale,
                SUM(CASE WHEN classification = 'wrong' THEN 1 ELSE 0 END) AS wrong,
                SUM(CASE WHEN classification = 'flat' THEN 1 ELSE 0 END) AS flat,
                SUM(CASE WHEN json_extract(claim_source_json, '$.tier') IN ('OFFICIAL', 'ATTRIBUTED')
                         THEN 1 ELSE 0 END) AS forwarded,
                SUM(CASE WHEN json_extract(claim_source_json, '$.kind') = 'telegram_member'
                         THEN 1 ELSE 0 END) AS original
         FROM telegram_group_calls
         WHERE chat_id = ? AND classification IS NOT NULL
         GROUP BY sender_id
         ORDER BY (early - wrong) DESC, early DESC, wrong ASC, display_name ASC
         LIMIT ?`,
      )
      .all(chatId, limit)
    return rows.map((row) => {
      if (
        typeof row.display_name !== 'string' ||
        typeof row.early !== 'number' ||
        typeof row.stale !== 'number' ||
        typeof row.wrong !== 'number' ||
        typeof row.flat !== 'number' ||
        typeof row.forwarded !== 'number' ||
        typeof row.original !== 'number'
      ) {
        throw new Error('Stored group source leaderboard row is invalid')
      }
      return {
        displayName: row.display_name,
        early: row.early,
        stale: row.stale,
        wrong: row.wrong,
        flat: row.flat,
        forwarded: row.forwarded,
        original: row.original,
        score: row.early - row.wrong,
      }
    })
  }

  forgetGroupSender(chatId: string, senderId: string): number {
    const rows = this.#database
      .prepare('SELECT call_id FROM telegram_group_calls WHERE chat_id = ? AND sender_id = ?')
      .all(chatId, senderId)
    const callIds = rows.flatMap((row): string[] =>
      typeof row.call_id === 'string' ? [row.call_id] : [],
    )
    if (callIds.length === 0) return 0

    this.#database.exec('BEGIN IMMEDIATE')
    try {
      const removeByCall = (table: string): void => {
        const statement = this.#database.prepare(`DELETE FROM ${table} WHERE call_id = ?`)
        for (const callId of callIds) statement.run(callId)
      }
      removeByCall('telegram_group_stances')
      removeByCall('telegram_scores')
      removeByCall('telegram_stances')
      removeByCall('telegram_messages')
      removeByCall('call_rescore_results')
      removeByCall('rescore_jobs')
      removeByCall('rescoring_results')
      removeByCall('call_evidence')
      removeByCall('paper_positions')
      removeByCall('actions')
      removeByCall('share_actions')
      removeByCall('telegram_group_calls')
      const deleteCall = this.#database.prepare('DELETE FROM calls WHERE call_id = ?')
      for (const callId of callIds) deleteCall.run(callId)
      this.#database.exec('COMMIT')
      return callIds.length
    } catch (error) {
      this.#database.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    this.#database.close()
  }

  #createTables(): void {
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        call_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        market_id TEXT NOT NULL,
        yes_token_id TEXT NOT NULL,
        said_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        claim_source_json TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS call_evidence (
        call_id TEXT PRIMARY KEY,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS actions (
        idempotency_key TEXT PRIMARY KEY,
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        action TEXT NOT NULL CHECK (action IN ('paper_yes', 'paper_no', 'log', 'dismiss')),
        status TEXT NOT NULL CHECK (status IN ('ok', 'rejected')),
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        device_token TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS share_actions (
        idempotency_key TEXT PRIMARY KEY,
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        status TEXT NOT NULL CHECK (status IN ('ok', 'rejected')),
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        device_token TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS paper_positions (
        id INTEGER PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE REFERENCES actions(idempotency_key),
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        side TEXT NOT NULL CHECK (side IN ('YES', 'NO')),
        stake_usd REAL NOT NULL,
        entry_price_pts REAL NOT NULL,
        shares REAL NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS rescoring_results (
        id INTEGER PRIMARY KEY,
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        horizon_ms INTEGER NOT NULL,
        called_it INTEGER,
        snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(call_id, horizon_ms)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pair_codes (
        code TEXT PRIMARY KEY,
        device_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_chats (
        chat_id TEXT PRIMARY KEY,
        device_token TEXT NOT NULL,
        label TEXT NOT NULL,
        muted_words TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        paired_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_messages (
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        chat_id TEXT NOT NULL REFERENCES telegram_chats(chat_id),
        message_id INTEGER NOT NULL,
        PRIMARY KEY (call_id, chat_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_stances (
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        chat_id TEXT NOT NULL REFERENCES telegram_chats(chat_id),
        user_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        stance TEXT NOT NULL CHECK (stance IN ('called', 'skip')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (call_id, chat_id, user_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS rescore_jobs (
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        kind TEXT NOT NULL CHECK (kind IN ('five_min', 'one_hour', 'resolution')),
        due_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'complete')),
        attempts INTEGER NOT NULL,
        PRIMARY KEY (call_id, kind)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS call_rescore_results (
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        kind TEXT NOT NULL CHECK (kind IN ('five_min', 'one_hour', 'resolution')),
        evaluated_at INTEGER NOT NULL,
        price_pts REAL NOT NULL,
        move_pts REAL NOT NULL,
        noise_pts REAL NOT NULL,
        market_closed INTEGER NOT NULL CHECK (market_closed IN (0, 1)),
        PRIMARY KEY (call_id, kind)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_scores (
        call_id TEXT NOT NULL REFERENCES calls(call_id),
        chat_id TEXT NOT NULL REFERENCES telegram_chats(chat_id),
        actor_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('calledIt', 'disciplined', 'wrong', 'missed')),
        points INTEGER NOT NULL,
        move_pts REAL NOT NULL,
        horizon TEXT NOT NULL CHECK (horizon IN ('one_hour', 'resolution')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (call_id, chat_id, actor_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_watched_groups (
        chat_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        watched_by TEXT NOT NULL,
        watched_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_group_calls (
        call_id TEXT PRIMARY KEY REFERENCES calls(call_id),
        chat_id TEXT NOT NULL REFERENCES telegram_watched_groups(chat_id),
        source_message_id INTEGER NOT NULL,
        reply_message_id INTEGER,
        sender_id TEXT NOT NULL,
        sender_display_name TEXT NOT NULL,
        message_text TEXT NOT NULL,
        posted_at INTEGER NOT NULL,
        before_window_start INTEGER NOT NULL,
        original_posted_at INTEGER,
        initial_verdict TEXT NOT NULL CHECK (initial_verdict IN ('UNPRICED', 'PARTLY', 'PRICED_IN', 'AGAINST', 'ILLIQUID')),
        claim_source_json TEXT,
        classification TEXT CHECK (classification IN ('early', 'stale', 'wrong', 'flat')),
        since_post_json TEXT NOT NULL DEFAULT '[]',
        rescore_lines_json TEXT NOT NULL DEFAULT '[]'
      ) STRICT;

      CREATE TABLE IF NOT EXISTS telegram_group_stances (
        call_id TEXT NOT NULL REFERENCES telegram_group_calls(call_id),
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        stance TEXT NOT NULL CHECK (stance IN ('called', 'skip')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (call_id, chat_id, user_id)
      ) STRICT;
    `)
  }

  #migrateTables(): void {
    const callColumns = this.#database.prepare('PRAGMA table_info(calls)').all()
    const hasCallClaimSource = callColumns.some((column) => column.name === 'claim_source_json')
    if (!hasCallClaimSource) {
      this.#database.exec('ALTER TABLE calls ADD COLUMN claim_source_json TEXT')
      this.#database.exec(
        `UPDATE calls
         SET claim_source_json = json_extract(payload_json, '$.claimSource')
         WHERE json_type(payload_json, '$.claimSource') = 'object'`,
      )
    }

    const actionColumns = this.#database.prepare('PRAGMA table_info(actions)').all()
    const hasActionDeviceToken = actionColumns.some((column) => column.name === 'device_token')
    if (!hasActionDeviceToken) {
      this.#database.exec('ALTER TABLE actions ADD COLUMN device_token TEXT')
    }

    const groupColumns = this.#database.prepare('PRAGMA table_info(telegram_group_calls)').all()
    const hasBeforeWindowStart = groupColumns.some((column) => column.name === 'before_window_start')
    if (!hasBeforeWindowStart) {
      this.#database.exec('ALTER TABLE telegram_group_calls ADD COLUMN before_window_start INTEGER')
      this.#database.exec(
        `UPDATE telegram_group_calls
         SET before_window_start = CASE
           WHEN original_posted_at IS NULL THEN posted_at - 3600000
           WHEN original_posted_at < posted_at - 86400000 THEN posted_at - 86400000
           ELSE original_posted_at
         END`,
      )
    }
    const hasSincePost = groupColumns.some((column) => column.name === 'since_post_json')
    if (!hasSincePost) {
      this.#database.exec(
        "ALTER TABLE telegram_group_calls ADD COLUMN since_post_json TEXT NOT NULL DEFAULT '[]'",
      )
    }
    const hasClaimSource = groupColumns.some((column) => column.name === 'claim_source_json')
    if (!hasClaimSource) {
      this.#database.exec('ALTER TABLE telegram_group_calls ADD COLUMN claim_source_json TEXT')
    }
  }
}

function groupCallFromRow(row: Record<string, unknown>): GroupCallRecord {
  if (
    typeof row.call_id !== 'string' ||
    typeof row.chat_id !== 'string' ||
    typeof row.source_message_id !== 'number' ||
    (row.reply_message_id !== null && typeof row.reply_message_id !== 'number') ||
    typeof row.sender_id !== 'string' ||
    typeof row.sender_display_name !== 'string' ||
    typeof row.message_text !== 'string' ||
    typeof row.posted_at !== 'number' ||
    typeof row.before_window_start !== 'number' ||
    (row.original_posted_at !== null && typeof row.original_posted_at !== 'number') ||
    !isVerdict(row.initial_verdict) ||
    (row.claim_source_json !== null && typeof row.claim_source_json !== 'string') ||
    (row.classification !== null && !isGroupSourceClassification(row.classification)) ||
    typeof row.since_post_json !== 'string' ||
    typeof row.rescore_lines_json !== 'string'
  ) {
    throw new Error('Stored Telegram group call is invalid')
  }
  const parsedSincePost: unknown = JSON.parse(row.since_post_json)
  if (!Array.isArray(parsedSincePost) || !parsedSincePost.every(isSincePostMove)) {
    throw new Error('Stored Telegram group call follow-ups are invalid')
  }
  const parsedLines: unknown = JSON.parse(row.rescore_lines_json)
  if (!Array.isArray(parsedLines) || !parsedLines.every((line) => typeof line === 'string')) {
    throw new Error('Stored Telegram group call rescore lines are invalid')
  }
  const parsedClaimSource = row.claim_source_json === null
    ? undefined
    : ClaimSource.safeParse(JSON.parse(row.claim_source_json))
  if (parsedClaimSource && !parsedClaimSource.success) {
    throw new Error('Stored Telegram group call claim source is invalid')
  }
  return {
    callId: row.call_id,
    chatId: row.chat_id,
    sourceMessageId: row.source_message_id,
    ...(row.reply_message_id === null ? {} : { replyMessageId: row.reply_message_id }),
    senderId: row.sender_id,
    senderDisplayName: row.sender_display_name,
    messageText: row.message_text,
    postedAt: row.posted_at,
    beforeWindowStart: row.before_window_start,
    ...(row.original_posted_at === null ? {} : { originalPostedAt: row.original_posted_at }),
    initialVerdict: row.initial_verdict,
    ...(parsedClaimSource ? { claimSource: parsedClaimSource.data } : {}),
    ...(row.classification === null ? {} : { classification: row.classification }),
    sincePost: parsedSincePost,
    rescoreLines: parsedLines,
  }
}

function telegramChatFromRow(row: Record<string, unknown>): TelegramChat {
  if (
    typeof row.chat_id !== 'string' ||
    typeof row.device_token !== 'string' ||
    typeof row.label !== 'string' ||
    typeof row.muted_words !== 'string' ||
    (row.active !== 0 && row.active !== 1)
  ) {
    throw new Error('Stored Telegram chat is invalid')
  }
  return {
    chatId: row.chat_id,
    deviceToken: row.device_token,
    label: row.label,
    mutedWords: row.muted_words,
    active: row.active === 1,
  }
}

function rescoreJobFromRow(row: Record<string, unknown>): RescoreJob {
  if (
    typeof row.call_id !== 'string' ||
    !isRescoreJobKind(row.kind) ||
    typeof row.due_at !== 'number' ||
    (row.status !== 'pending' && row.status !== 'complete') ||
    typeof row.attempts !== 'number'
  ) {
    throw new Error('Stored rescore job is invalid')
  }
  return {
    callId: row.call_id,
    kind: row.kind,
    dueAt: row.due_at,
    status: row.status,
    attempts: row.attempts,
  }
}

function rescoreResultFromRow(row: Record<string, unknown>): RescoreResult {
  if (
    typeof row.call_id !== 'string' ||
    !isRescoreJobKind(row.kind) ||
    typeof row.evaluated_at !== 'number' ||
    typeof row.price_pts !== 'number' ||
    typeof row.move_pts !== 'number' ||
    typeof row.noise_pts !== 'number' ||
    (row.market_closed !== 0 && row.market_closed !== 1)
  ) {
    throw new Error('Stored rescore result is invalid')
  }
  return {
    callId: row.call_id,
    kind: row.kind,
    evaluatedAt: row.evaluated_at,
    pricePts: row.price_pts,
    movePts: row.move_pts,
    noisePts: row.noise_pts,
    marketClosed: row.market_closed === 1,
  }
}

function isRescoreJobKind(value: unknown): value is RescoreJobKind {
  return value === 'five_min' || value === 'one_hour' || value === 'resolution'
}

function isScoreStatus(value: unknown): value is ScoreStatus {
  return value === 'calledIt' || value === 'disciplined' || value === 'wrong' || value === 'missed'
}

function isGroupSourceClassification(value: unknown): value is GroupSourceClassification {
  return value === 'early' || value === 'stale' || value === 'wrong' || value === 'flat'
}

function isSincePostMove(value: unknown): value is SincePostMove {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return (
    (item.horizon === '60s' || item.horizon === '5m' || item.horizon === '1h') &&
    typeof item.movePts === 'number' &&
    Number.isFinite(item.movePts) &&
    typeof item.z === 'number' &&
    Number.isFinite(item.z)
  )
}

function isVerdict(value: unknown): value is VerdictSnapshot['verdict'] {
  return (
    value === 'UNPRICED' ||
    value === 'PARTLY' ||
    value === 'PRICED_IN' ||
    value === 'AGAINST' ||
    value === 'ILLIQUID'
  )
}

function actionFromRow(row: Record<string, unknown>): StoredAction {
  if (
    typeof row.call_id !== 'string' ||
    typeof row.idempotency_key !== 'string' ||
    !isAction(row.action) ||
    (row.status !== 'ok' && row.status !== 'rejected') ||
    typeof row.detail !== 'string'
  ) {
    throw new Error('Stored action is invalid')
  }
  return {
    callId: row.call_id,
    idempotencyKey: row.idempotency_key,
    action: row.action,
    status: row.status,
    detail: row.detail,
  }
}

function isAction(value: unknown): value is CallAction {
  return (
    value === 'paper_yes' ||
    value === 'paper_no' ||
    value === 'log' ||
    value === 'dismiss' ||
    value === 'share'
  )
}

function dailyPaperPositionFromRow(row: Record<string, unknown>): DailyPaperPosition {
  if (
    typeof row.yes_token_id !== 'string' ||
    (row.side !== 'YES' && row.side !== 'NO') ||
    typeof row.stake_usd !== 'number' ||
    typeof row.entry_price_pts !== 'number' ||
    typeof row.shares !== 'number'
  ) {
    throw new Error('Stored daily paper position is invalid')
  }
  return {
    yesTokenId: row.yes_token_id,
    side: row.side,
    stakeUsd: row.stake_usd,
    entryPricePts: row.entry_price_pts,
    shares: row.shares,
  }
}

function isCallEvidence(value: unknown): value is CallEvidence {
  if (typeof value !== 'object' || value === null) return false
  const evidence = value as Record<string, unknown>
  if (
    typeof evidence.callId !== 'string' ||
    typeof evidence.computedAt !== 'number' ||
    typeof evidence.verdictInputs !== 'object' ||
    evidence.verdictInputs === null ||
    typeof evidence.primary !== 'object' ||
    evidence.primary === null
  ) return false
  const inputs = evidence.verdictInputs as Record<string, unknown>
  const primary = evidence.primary as Record<string, unknown>
  return (
    typeof inputs.saidAt === 'number' &&
    typeof inputs.windowStart === 'number' &&
    typeof inputs.windowEnd === 'number' &&
    (inputs.expectedDirection === 'up' || inputs.expectedDirection === 'down') &&
    primary.venue === 'polymarket' &&
    typeof primary.tokenId === 'string' &&
    Array.isArray(primary.points)
  )
}
