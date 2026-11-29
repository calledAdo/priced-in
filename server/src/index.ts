import type { Server } from 'node:http'
import { serve } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import { CallLedger } from './calls/ledger.js'
import { CallStore } from './calls/store.js'
import { LiveExecutorStub, PaperExecutor } from './trading/executor.js'
import { config } from './config.js'
import { selectExtractor } from './extract/select.js'
import { selectAiClient } from './ai/index.js'
import { createHttpApp, PairCodeStore } from './http.js'
import { PolymarketFeed, searchCandidates } from './markets/polymarket.js'
import { ReplayClock } from './replay/clock.js'
import { ReplayFeed } from './replay/feed.js'
import { ReplayRulesExtractor } from './replay/extractor.js'
import { loadReplay, replaySpeedFromEnv } from './replay/load.js'
import { ReplayStt } from './replay/stt.js'
import { Session, type CandidateSearch } from './session/session.js'
import { loadPresets } from './session/presets.js'
import { DeepgramStt } from './speech/deepgram.js'
import { DeepgramTopicCapture, UnavailableTopicCapture } from './speech/topic.js'
import { WebSocketGateway } from './ws/gateway.js'
import { createTelegramIntegration } from './telegram/index.js'
import { NOISE_LOOKBACK_MS, type CallCard, type ServerMsg } from '@pricedin/shared'
import {
  HyperliquidFeed,
  HyperliquidUniverse,
  VerdictRelatedTracker,
  type RelatedTracker,
} from './instruments/index.js'
import { OpenMarketRouter, type MarketRouter } from './markets/router.js'
import { MarketFinder } from './markets/finder.js'
import { ReplayRelatedFeed } from './replay/related-feed.js'
import { replayClaimSource } from './replay/provenance.js'
import {
  BlsCalendarConfirmer,
  CompositeConfirmer,
  FedFeedConfirmer,
  FetchSourceHttpClient,
  FomcCalendarConfirmer,
  SecEdgarConfirmer,
  type ClaimConfirmer,
} from './sources/index.js'
import {
  CLOB_HISTORY_URL,
  HYPERLIQUID_INFO_URL,
  POLYMARKET_MARKET_WS_URL,
  buildSessionEvidence,
  compactRelatedPoints,
  type CallEvidence,
  type EvidenceSource,
} from './evidence/index.js'

const presets = await loadPresets(undefined, config.DEMO)
const aiClient = selectAiClient(config)
const hyperliquidUniverse = new HyperliquidUniverse()
const marketFinder = new MarketFinder({
  aiClient,
  aiTimeoutMs: config.AI_TIMEOUT_MS,
  search: searchCandidates,
  universe: hyperliquidUniverse,
})
const openMarketRouter = new OpenMarketRouter({
  finder: marketFinder,
  // Plan + search + rank needs ~8-10 s on the gateway; ranking is what picks the right market.
  deadlineMs: Math.max(config.AI_TIMEOUT_MS, 10_000),
  mode: aiClient ? 'ai' : 'keyword',
})
const replaySpeed = replaySpeedFromEnv(process.env.REPLAY_SPEED ?? (config.DEMO ? '2' : undefined))
const callStore = new CallStore()
let telegramBotUsername: string | undefined
if (config.TELEGRAM_BOT_TOKEN) {
  // One getMe at startup; the pairing screen shows this name instead of a hardcoded one.
  void fetch(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/getMe`, { signal: AbortSignal.timeout(5_000) })
    .then(async (response) => {
      const body = (await response.json()) as { ok?: boolean; result?: { username?: unknown } }
      if (body.ok && typeof body.result?.username === 'string') telegramBotUsername = body.result.username
    })
    .catch(() => console.error('Telegram getMe failed; the pairing screen will not name the bot'))
}
const app = createHttpApp(config, new PairCodeStore(Date.now, undefined, callStore), callStore, () => telegramBotUsername)
const sourceHttp = new FetchSourceHttpClient()
const fedFeedConfirmer = config.FED_FEED_CONFIRM_ENABLED ? new FedFeedConfirmer(sourceHttp) : undefined
const sourceConfirmers: ClaimConfirmer[] = [
  ...(config.FOMC_CONFIRM_ENABLED ? [new FomcCalendarConfirmer(sourceHttp)] : []),
  ...(fedFeedConfirmer ? [fedFeedConfirmer] : []),
  ...(config.SEC_CONFIRM_ENABLED && config.SEC_USER_AGENT
    ? [new SecEdgarConfirmer(sourceHttp, config.SEC_USER_AGENT)]
    : []),
  ...(config.BLS_CONFIRM_ENABLED ? [new BlsCalendarConfirmer(sourceHttp)] : []),
]
const sourceConfirmer = new CompositeConfirmer(sourceConfirmers)
const activeDeviceToken = (): string =>
  callStore.listActiveTelegramChats()[0]?.deviceToken ?? 'unpaired-device'
const telegram = createTelegramIntegration({
  store: callStore,
  config,
  deviceToken: activeDeviceToken,
})
telegram.start()
const webSocketServer = new WebSocketServer({ noServer: true })

new WebSocketGateway({
  demo: config.DEMO,
  presets,
  isPaired: (deviceToken) => callStore.isDevicePaired(deviceToken),
  createSession: async (sink, mode, presetId, deviceToken) => {
    const sessionDevice = (): string => deviceToken ?? activeDeviceToken()
    if (mode === 'replay') {
      if (!presetId) throw new Error('Replay mode requires a replay preset')
      const replay = await loadReplay(presetId)
      const clock = new ReplayClock(replaySpeed)
      const marketFeed = new ReplayFeed(replay.tapes, Date.parse(replay.meta.eventStartIso), clock)
      // T8 cross-venue wiring: the related feed advances on the same replay clock.
      const relatedFeed = new ReplayRelatedFeed(
        replay.related,
        Date.parse(replay.meta.eventStartIso),
        clock,
      )
      const relatedTracker = new VerdictRelatedTracker(
        relatedFeed,
      )
      const timeOffsetMs = Date.parse(replay.meta.eventStartIso) - clock.virtualStartMs
      const stt = new ReplayStt(replay.segments, clock)
      return createSession({
        sink,
        deviceToken: sessionDevice,
        marketFeed,
        stt,
        search: async () => replay.meta.markets,
        extractor: new ReplayRulesExtractor(replay.meta.markets),
        clock,
        relatedTracker,
        initialClaimSource: (quote, checkedAt) => replayClaimSource(replay.meta, replay.segments, quote, checkedAt),
        mode: 'replay',
        presetId,
        timeOffsetMs,
        evidenceSource: (call, broadcastDelayMs, yesTokenId) =>
          historySource(call, timeOffsetMs, broadcastDelayMs, yesTokenId),
        relatedEvidence: (call) => call.related?.flatMap((related) => {
          const instrument = replay.related.find(({ symbol }) => symbol === related.symbol)
          if (!instrument) return []
          const start = call.saidAt - NOISE_LOOKBACK_MS
          const end = call.windowEndsAt
          return [{
            venue: related.venue,
            symbol: related.symbol,
            source: {
              url: 'https://api.binance.com/api/v3/klines',
              params: {
                symbol: instrument.sourceSymbol,
                interval: '1m',
                startTime: String(Math.floor(start + timeOffsetMs)),
                endTime: String(Math.floor(end + timeOffsetMs)),
                limit: '1000',
              },
            },
            points: compactRelatedPoints(
              relatedFeed.points(related.symbol).map((point) => ({ ...point, t: point.t + timeOffsetMs })),
              start + timeOffsetMs,
              end + timeOffsetMs,
            ),
          }]
        }),
      })
    }
    if (config.DEMO) {
      throw new Error('DEMO mode uses replay presets; select one of the replay sessions')
    }
    if (!config.DEEPGRAM_API_KEY) {
      throw new Error('Live mode requires DEEPGRAM_API_KEY')
    }
    const marketFeed = new PolymarketFeed()
    // T8 cross-venue wiring: one Hyperliquid feed (and one allMids WS) per live session.
    const reportRelatedError = onceErrorReporter()
    const relatedFeed = new HyperliquidFeed({ reportError: reportRelatedError })
    const relatedTracker = new VerdictRelatedTracker(relatedFeed)
    return createSession({
      sink,
      deviceToken: sessionDevice,
      marketFeed,
      stt: new DeepgramStt(config.DEEPGRAM_API_KEY),
      search: searchCandidates,
      relatedTracker,
      marketRouter: openMarketRouter,
      statusDetail: presetId === 'open' && !aiClient ? 'auto-match: keyword mode' : undefined,
      reportRelatedError,
      confirmer: sourceConfirmer,
      delayedConfirmer: fedFeedConfirmer,
      mode: 'live',
      presetId,
      evidenceSource: (call, _broadcastDelayMs, yesTokenId = call.market.yesTokenId) => ({
        url: POLYMARKET_MARKET_WS_URL,
        params: { assets_ids: [yesTokenId], type: 'market' },
      }),
      relatedEvidence: (call) => call.related?.map((related) => ({
        venue: related.venue,
        symbol: related.symbol,
        source: {
          url: HYPERLIQUID_INFO_URL,
          params: {
            method: 'POST',
            body: {
              type: 'candleSnapshot',
              req: {
                coin: related.symbol,
                interval: '1m',
                startTime: call.saidAt - NOISE_LOOKBACK_MS,
                endTime: call.windowEndsAt,
              },
            },
          },
        },
        points: compactRelatedPoints(
          relatedFeed.points(related.symbol),
          call.saidAt - NOISE_LOOKBACK_MS,
          call.windowEndsAt,
        ),
      })),
    })
  },
  createTopicCapture: () =>
    config.DEMO || !config.DEEPGRAM_API_KEY
      ? new UnavailableTopicCapture()
      : new DeepgramTopicCapture(config.DEEPGRAM_API_KEY),
}).attach(webSocketServer)

function createSession(options: {
  sink: (message: ServerMsg) => void
  deviceToken: () => string
  marketFeed: PolymarketFeed | ReplayFeed
  stt: DeepgramStt | ReplayStt
  search: CandidateSearch
  extractor?: ReturnType<typeof selectExtractor> | ReplayRulesExtractor
  clock?: ReplayClock
  relatedTracker?: RelatedTracker
  marketRouter?: MarketRouter
  statusDetail?: string
  reportRelatedError?: (error: Error) => void
  confirmer?: ClaimConfirmer
  delayedConfirmer?: ClaimConfirmer
  initialClaimSource?: (quote: string, checkedAt: number) => ReturnType<typeof replayClaimSource>
  mode?: 'live' | 'replay'
  presetId?: string
  timeOffsetMs?: number
  evidenceSource: (call: CallCard, broadcastDelayMs: number, yesTokenId?: string) => EvidenceSource
  relatedEvidence?: (call: CallCard) => CallEvidence['related']
}): Session {
  const currentYesMid = (tokenId: string): number | undefined =>
    options.marketFeed.tape(tokenId).latest()?.mid
  const executor = config.TRADING_MODE === 'live'
    ? new LiveExecutorStub()
    : new PaperExecutor(currentYesMid)
  const ledger = new CallLedger(callStore, {
    executor,
    currentYesMid,
    deviceToken: options.deviceToken,
    limits: {
      maxTradeUsd: config.TRADE_MAX_USD ?? 20,
      maxDailyStakeUsd: config.TRADE_DAILY_MAX_USD ?? 100,
      maxDailyLossUsd: config.TRADE_DAILY_LOSS_MAX_USD ?? 50,
    },
  })
  return new Session({
    marketFeed: options.marketFeed,
    stt: options.stt,
    extractor:
      options.extractor ??
      selectExtractor({
        aiClient,
        aiTimeoutMs: config.AI_TIMEOUT_MS,
        demo: config.DEMO,
        universe: hyperliquidUniverse,
      }),
    searchCandidates: options.search,
    clock: options.clock,
    relatedTracker: options.relatedTracker,
    marketRouter: options.marketRouter,
    statusDetail: options.statusDetail,
    reportError: options.reportRelatedError,
    confirmer: options.confirmer,
    delayedConfirmer: options.delayedConfirmer,
    onSourceUpgrade: (call) => {
      if (!call.claimSource) return
      callStore.updateClaimSource(call.callId, call.claimSource)
      telegram.onSourceUpgrade(call.callId)
    },
    initialClaimSource: options.initialClaimSource,
    mode: options.mode,
    presetId: options.presetId,
    sink: (message: ServerMsg) => {
      options.sink(message)
      if (message.type === 'call.update') {
        callStore.updateCallSnapshot(message.callId, message.snapshot, {
          related: message.related,
          impacts: message.impacts,
        })
      }
      if (message.type === 'call.update' && message.snapshot.final) {
        telegram.onCallFinal(message.callId, message.snapshot)
      }
    },
    // telegram.onCall persists the call (store.saveCall) and schedules rescoring.
    onCall: (call) => telegram.onCall(call),
    onCallFinal: (call, broadcastDelayMs) => {
      callStore.saveEvidence(buildSessionEvidence({
        call,
        computedAt: Date.now(),
        points: options.marketFeed.tape(call.market.yesTokenId).points(),
        source: options.evidenceSource(call, broadcastDelayMs),
        broadcastDelayMs,
        timeOffsetMs: options.timeOffsetMs,
        related: options.relatedEvidence?.(call),
        impactTapes: call.impacts?.map((line) => ({
          line,
          points: options.marketFeed.tape(line.yesTokenId).points(),
          source: options.evidenceSource(call, broadcastDelayMs, line.yesTokenId),
        })),
      }))
    },
    act: async (request) => {
      const receipt = request.action === 'share'
        ? await telegram.share(request, options.deviceToken())
        : await ledger.act(request)
      telegram.onReceipt(receipt)
      return receipt
    },
  })
}

function historySource(
  call: CallCard,
  timeOffsetMs: number,
  broadcastDelayMs: number,
  yesTokenId = call.market.yesTokenId,
): EvidenceSource {
  return {
    url: CLOB_HISTORY_URL,
    params: {
      market: yesTokenId,
      startTs: String(Math.floor((call.saidAt + timeOffsetMs - broadcastDelayMs - NOISE_LOOKBACK_MS) / 1_000)),
      endTs: String(Math.floor((call.windowEndsAt + timeOffsetMs) / 1_000)),
      fidelity: '1',
    },
  }
}

function onceErrorReporter(): (error: Error) => void {
  let reported = false
  return (error) => {
    if (reported) return
    reported = true
    console.error(`Related instrument feed: ${error.message}`)
  }
}

const server = serve({ fetch: app.fetch, port: config.PORT }) as Server
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
  if (pathname !== '/ws') {
    socket.destroy()
    return
  }
  webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
    webSocketServer.emit('connection', webSocket, request)
  })
})

server.on('listening', () => {
  console.log(`Priced In? server listening on http://localhost:${config.PORT}`)
  if (config.TRADING_MODE === 'live') {
    console.warn('TRADING_MODE=live: live trading not enabled in this build; all orders reject')
  }
})

function shutdown(): void {
  webSocketServer.close()
  server.close(() => {
    void telegram.stop()
    callStore.close()
    process.exit(0)
  })
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
