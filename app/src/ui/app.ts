import { AudioInputSource, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import { raiseClaimSource, type CallAction, type CallCard, type Preset, type ServerMsg, type VerdictSnapshot } from '@pricedin/shared'
import { AudioBatcher, levelBar, pcmRms } from '../audio.js'
import type { PairingGateway } from '../net/pairing.js'
import type { AppSocket } from '../net/socket.js'
import { toUiEvent, type UiEvent } from './events.js'
import type { Layout } from './layout.js'
import type { Renderer } from './renderer.js'
import {
  cardLayout,
  connectingLayout,
  holdFooter,
  listeningLayout,
  pairLayout,
  setupLayout,
  type CardView,
  type ListeningView,
  type Screen,
} from './screens.js'

type ScreenName = 'connecting' | 'pair' | 'setup' | 'listening' | 'card'
type AppBridge = Pick<EvenAppBridge, 'audioControl' | 'shutDownPageContainer'>
type EmptyState = Record<string, never>
const PAIR_HELLO_INTERVAL_MS = 5_000
const MIC_RENDER_INTERVAL_MS = 250
const CONFIRM_WINDOW_MS = 10_000
const CANCELLED_FOOTER_MS = 1_500
type TradeAction = Extract<CallAction, 'paper_yes' | 'paper_no'>

interface ArmedConfirmation {
  callId: string
  action: TradeAction
  detail: string
  expiresAt: number
}

export class AppController {
  private currentScreen: ScreenName = 'connecting'
  private presets: Preset[] = []
  private calls: CallCard[] = []
  private readonly remainingSecondsByCall = new Map<string, number>()
  private currentCallIndex = 0
  private topic = 'Live session'
  private sessionStartedAt = Date.now()
  private sessionStatus: 'idle' | 'preparing' | 'listening' | 'stopped' | 'error' = 'idle'
  private sessionMode: 'live' | 'replay' = 'replay'
  private transcript = ''
  private sessionDetail = ''
  private micBar = levelBar(0)
  private micActive = false
  private pushToTalk = false
  private paperSide: 'YES' | 'NO' = 'YES'
  private footer?: string
  private holdStartedAt?: number
  private holdCallId?: string
  private holdIsConfirmation = false
  private newCallsDuringHold = 0
  private holdTimer?: ReturnType<typeof setInterval>
  private footerTimer?: ReturnType<typeof setTimeout>
  private confirmation?: ArmedConfirmation
  private confirmationTimer?: ReturnType<typeof setTimeout>
  private displayTimer?: ReturnType<typeof setInterval>
  private pairCode?: string
  private pairBotUsername?: string
  private pairExpiresAt?: number
  private pairHeartbeatTimer?: ReturnType<typeof setInterval>
  private pairRefreshTimer?: ReturnType<typeof setTimeout>
  private pairRequestInFlight = false
  private lastMicRenderAt = Number.NEGATIVE_INFINITY
  private readonly batcher: AudioBatcher

  private readonly connectingScreen: Screen<EmptyState> = {
    layout: () => connectingLayout(),
    handle: (event) => this.handleRootEvent(event),
  }

  private readonly pairScreen: Screen<{ code?: string; botUsername?: string; detail: string }> = {
    layout: ({ code, botUsername, detail }) => pairLayout({ code, botUsername, detail }),
    handle: (event) => {
      if (event.type === 'click') {
        this.socket.sendHello()
        void this.requestPairCode()
      }
      else return this.handleRootEvent(event)
    },
  }

  private readonly setupScreen: Screen<{ presets: readonly Preset[] }> = {
    layout: ({ presets }) => setupLayout(presets),
    handle: (event) => this.handleSetupEvent(event),
  }

  private readonly listeningScreen: Screen<ListeningView> = {
    layout: listeningLayout,
    handle: (event) => this.handleRootEvent(event),
  }

  private readonly cardScreen: Screen<CardView> = {
    layout: cardLayout,
    handle: (event) => this.handleCardEvent(event),
  }

  constructor(
    private readonly bridge: AppBridge,
    private readonly renderer: Renderer,
    private readonly socket: AppSocket,
    private readonly storage: Storage,
    private readonly pairing: PairingGateway,
    private readonly onError: (error: unknown) => void = console.error,
  ) {
    this.batcher = new AudioBatcher((frame) => this.socket.sendAudio(frame))
  }

  async start(): Promise<void> {
    await this.render()
    this.displayTimer = setInterval(() => {
      if (this.currentScreen === 'listening' || this.currentScreen === 'card') void this.render()
    }, 1_000)
  }

  async stop(): Promise<void> {
    this.clearHold()
    this.disarmConfirmation(false)
    this.clearFooterTimer()
    this.stopPairing()
    if (this.displayTimer) clearInterval(this.displayTimer)
    this.displayTimer = undefined
    await this.setMic(false)
    this.socket.stop()
  }

  onEvenHubEvent(event: EvenHubEvent): void {
    if (event.audioEvent) {
      this.handleAudio(event.audioEvent.audioPcm)
      return
    }
    const uiEvent = toUiEvent(event)
    if (!uiEvent) return
    void this.handleUiEvent(uiEvent).catch(this.onError)
  }

  onServerMessage(message: ServerMsg): void {
    switch (message.type) {
      case 'welcome':
        this.presets = message.presets
        if (message.paired || message.demo) {
          this.stopPairing()
          this.currentScreen = 'setup'
          this.sessionDetail = ''
        } else {
          this.currentScreen = 'pair'
          this.sessionDetail = 'Requesting a pairing code…'
          this.startPairing()
        }
        break
      case 'session.state':
        this.sessionStatus = message.status
        this.sessionDetail = message.detail ?? ''
        if (message.sessionId) this.storage.setItem('pricedin.lastSessionId', message.sessionId)
        if (message.topic) this.topic = message.topic
        if (message.status === 'preparing' || message.status === 'listening' || message.status === 'error') {
          this.currentScreen = 'listening'
        } else if (message.status === 'idle' || message.status === 'stopped') {
          this.currentScreen = 'setup'
        }
        void this.updateSessionMic().catch(this.onError)
        break
      case 'topic.heard':
        this.topic = message.text
        this.startSession({ topic: message.text, mode: 'live' })
        break
      case 'transcript':
        this.transcript = message.text
        break
      case 'call.new':
        {
          const { index, added } = this.upsertCall(message.call)
          if (this.holdCallId !== undefined) {
            if (added) this.newCallsDuringHold += 1
          } else {
            this.currentCallIndex = index
            this.paperSide = 'YES'
            this.footer = undefined
            this.currentScreen = 'card'
          }
        }
        break
      case 'call.update':
        this.updateCall(message.callId, message.snapshot, message.related, message.impacts)
        break
      case 'call.source':
        {
          const index = this.calls.findIndex((call) => call.callId === message.callId)
          const call = this.calls[index]
          if (call) this.calls[index] = { ...call, claimSource: raiseClaimSource(call.claimSource, message.claimSource) }
        }
        break
      case 'call.receipt':
        {
          const sent = this.socket.findPendingAction(message.idempotencyKey)
          if (message.status === 'needs_confirm' && sent?.callId === message.callId && sent.confirmed !== true && isTradeAction(sent.action)) {
            this.armConfirmation(message.callId, sent.action, message.detail)
          }
          if (this.calls[this.currentCallIndex]?.callId === message.callId) {
            this.clearFooterTimer()
            this.footer = message.detail
          }
        }
        break
      case 'error':
        this.sessionDetail = `${message.code}: ${message.message}`
        break
      case 'pong':
        return
    }
    void this.render()
  }

  private async handleUiEvent(event: UiEvent): Promise<void> {
    switch (this.currentScreen) {
      case 'connecting':
        await this.connectingScreen.handle(event, {})
        return
      case 'pair':
        await this.pairScreen.handle(event, { detail: this.sessionDetail })
        return
      case 'setup':
        await this.setupScreen.handle(event, { presets: this.presets })
        return
      case 'listening':
        await this.listeningScreen.handle(event, this.listeningState())
        return
      case 'card':
        await this.cardScreen.handle(event, this.cardState())
    }
  }

  private render(): Promise<void> {
    let layout: Layout
    switch (this.currentScreen) {
      case 'connecting':
        layout = this.connectingScreen.layout({})
        break
      case 'pair':
        layout = this.pairScreen.layout({ code: this.pairCode, botUsername: this.pairBotUsername, detail: this.sessionDetail })
        break
      case 'setup':
        layout = this.setupScreen.layout({ presets: this.presets })
        break
      case 'listening':
        layout = this.listeningScreen.layout(this.listeningState())
        break
      case 'card':
        layout = this.cardScreen.layout(this.cardState())
        break
    }
    return this.renderer.render(layout)
  }

  private listeningState(): ListeningView {
    return {
      topic: this.topic,
      elapsed: elapsed(this.sessionStartedAt),
      micBar: this.micBar,
      transcript: this.transcript,
      detail: this.sessionDetail,
    }
  }

  private cardState(): CardView {
    const call = this.calls[this.currentCallIndex]
    if (!call) throw new Error('Cannot render card without a call')
    return {
      call,
      index: this.currentCallIndex,
      count: this.calls.length,
      topic: this.topic,
      remainingSeconds: this.remainingSecondsByCall.get(call.callId) ?? initialRemainingSeconds(call),
      footer: this.footer,
      paperSide: this.paperSide,
      newCallCount: this.newCallsDuringHold,
    }
  }

  private async handleRootEvent(event: UiEvent): Promise<void> {
    if (event.type === 'foregroundEnter') {
      if (this.shouldUseMic()) await this.bridge.audioControl(true, AudioInputSource.Glasses)
      return
    }
    if (event.type === 'foregroundExit') return
    if (event.type === 'doubleClick') {
      await this.setMic(false)
      this.socket.stop()
      await this.bridge.shutDownPageContainer(1)
    } else if (event.type === 'exit') {
      await this.stop()
    }
  }

  private async handleSetupEvent(event: UiEvent): Promise<void> {
    if (event.type === 'longPress') {
      if (this.pushToTalk) return
      this.pushToTalk = true
      this.socket.send({ type: 'topic.audio.begin' })
      await this.setMic(true)
      return
    }
    if (event.type === 'longPressRelease') {
      if (!this.pushToTalk) return
      this.batcher.flush()
      this.pushToTalk = false
      this.socket.send({ type: 'topic.audio.end' })
      await this.updateSessionMic()
      return
    }
    if (event.type === 'click') {
      const preset = this.presets[event.selectedIndex ?? 0]
      if (preset) this.startSession({ presetId: preset.presetId, topic: preset.label, mode: preset.mode })
      return
    }
    await this.handleRootEvent(event)
  }

  private async handleCardEvent(event: UiEvent): Promise<void> {
    const call = this.calls[this.currentCallIndex]
    if (!call) return
    if (event.type === 'longPress') {
      if (this.holdStartedAt !== undefined) return
      const confirming = this.isConfirmationArmed(call.callId)
      this.holdStartedAt = Date.now()
      this.holdCallId = call.callId
      this.holdIsConfirmation = confirming
      this.newCallsDuringHold = 0
      this.clearFooterTimer()
      this.footer = holdFooter(0, confirming)
      this.holdTimer = setInterval(() => {
        if (this.holdStartedAt === undefined) return
        this.footer = holdFooter(Date.now() - this.holdStartedAt, this.holdIsConfirmation)
        void this.render()
      }, 100)
      await this.render()
      return
    }
    if (event.type === 'longPressRelease') {
      const heldFor = this.holdStartedAt === undefined ? 0 : Date.now() - this.holdStartedAt
      const heldCallId = this.holdCallId
      const wasConfirmation = this.holdIsConfirmation
      const heldCallIndex = heldCallId === undefined ? -1 : this.calls.findIndex((candidate) => candidate.callId === heldCallId)
      this.clearHold()
      if (heldCallIndex >= 0) {
        this.currentCallIndex = heldCallIndex
        this.currentScreen = 'card'
      }
      if (heldFor >= 800 && heldCallId !== undefined) {
        const armed = wasConfirmation && this.confirmation?.callId === heldCallId && Date.now() < this.confirmation.expiresAt
          ? this.confirmation
          : undefined
        if (wasConfirmation && !armed) {
          this.footer = 'confirm expired'
        } else {
          const action = armed?.action ?? (this.paperSide === 'NO' ? 'paper_no' : 'paper_yes')
          if (armed) this.disarmConfirmation(false)
          this.footer = armed ? 'Confirming…' : `Sending paper ${this.paperSide} $20…`
          this.sendCallAction(heldCallId, action, Boolean(armed))
        }
      } else {
        this.showCancelledFooter(heldCallId)
      }
      await this.render()
      return
    }
    if (event.type === 'doubleClick') {
      this.clearHold()
      this.disarmConfirmation(true)
      this.sendCallAction(call.callId, 'log')
      this.currentScreen = 'listening'
      await this.render()
      return
    }
    if (event.type === 'scrollUp' || event.type === 'scrollDown') {
      this.clearHold()
      const confirmationExpired = this.disarmConfirmation(true)
      const direction = event.type === 'scrollUp' ? -1 : 1
      this.currentCallIndex = (this.currentCallIndex + direction + this.calls.length) % this.calls.length
      this.paperSide = 'YES'
      if (!confirmationExpired) this.footer = undefined
      await this.render()
      return
    }
    if (event.type === 'menu') {
      if (event.itemId === 1) {
        this.clearFooterTimer()
        this.footer = 'Sharing…'
        this.sendCallAction(call.callId, 'share')
      } else if (event.itemId === 2) {
        this.paperSide = 'NO'
        this.footer = undefined
      } else if (event.itemId === 3) {
        this.socket.send({ type: 'market.mute', marketId: call.market.marketId })
        this.footer = 'Market muted'
      } else if (event.itemId === 4) {
        this.disarmConfirmation(false)
        this.socket.send({ type: 'session.stop' })
        this.sessionStatus = 'stopped'
        this.currentScreen = 'setup'
        await this.updateSessionMic()
      }
      await this.render()
      return
    }
    await this.handleRootEvent(event)
  }

  private startSession(input: { presetId?: string; topic: string; mode: 'live' | 'replay' }): void {
    this.sessionMode = input.mode
    this.topic = input.topic
    this.sessionStartedAt = Date.now()
    this.sessionDetail = 'Preparing markets…'
    this.transcript = ''
    this.calls = []
    this.remainingSecondsByCall.clear()
    this.currentCallIndex = 0
    this.paperSide = 'YES'
    this.footer = undefined
    this.clearHold()
    this.disarmConfirmation(false)
    this.clearFooterTimer()
    this.lastMicRenderAt = Number.NEGATIVE_INFINITY
    this.currentScreen = 'listening'
    this.socket.send({
      type: 'session.start',
      presetId: input.presetId,
      topic: input.presetId ? undefined : input.topic,
      mode: input.mode,
      broadcastDelayMs: 0,
    })
    void this.render()
  }

  private handleAudio(pcm: Uint8Array): void {
    if (!this.shouldUseMic()) return
    this.micBar = levelBar(pcmRms(pcm))
    this.batcher.add(pcm)
    const now = Date.now()
    if (this.currentScreen === 'listening' && now - this.lastMicRenderAt >= MIC_RENDER_INTERVAL_MS) {
      this.lastMicRenderAt = now
      void this.render()
    }
  }

  private shouldUseMic(): boolean {
    return this.pushToTalk || (this.sessionStatus === 'listening' && this.sessionMode === 'live')
  }

  private updateSessionMic(): Promise<void> {
    return this.setMic(this.shouldUseMic())
  }

  private async setMic(enabled: boolean): Promise<void> {
    if (enabled === this.micActive) return
    if (!enabled) this.batcher.flush()
    const succeeded = await this.bridge.audioControl(enabled, enabled ? AudioInputSource.Glasses : undefined)
    if (!succeeded) throw new Error(`Could not ${enabled ? 'start' : 'stop'} glasses audio`)
    this.micActive = enabled
    if (!enabled) this.micBar = levelBar(0)
  }

  private upsertCall(call: CallCard): { index: number; added: boolean } {
    const index = this.calls.findIndex((existing) => existing.callId === call.callId)
    if (index < 0) {
      this.calls.push(call)
      this.remainingSecondsByCall.set(call.callId, initialRemainingSeconds(call))
      return { index: this.calls.length - 1, added: true }
    }
    this.calls[index] = call
    if (!this.remainingSecondsByCall.has(call.callId)) {
      this.remainingSecondsByCall.set(call.callId, initialRemainingSeconds(call))
    }
    return { index, added: false }
  }

  private updateCall(
    callId: string,
    snapshot: VerdictSnapshot,
    related: CallCard['related'],
    impacts: CallCard['impacts'],
  ): void {
    const index = this.calls.findIndex((call) => call.callId === callId)
    const call = this.calls[index]
    if (!call) return
    this.calls[index] = {
      ...call,
      snapshot,
      related: related ?? call.related,
      impacts: impacts ?? call.impacts,
    }
    const remaining = this.remainingSecondsByCall.get(callId) ?? initialRemainingSeconds(call)
    this.remainingSecondsByCall.set(callId, snapshot.final ? 0 : Math.max(0, remaining - 1))
  }

  private clearHold(): void {
    if (this.holdTimer) clearInterval(this.holdTimer)
    this.holdTimer = undefined
    this.holdStartedAt = undefined
    this.holdCallId = undefined
    this.holdIsConfirmation = false
    this.newCallsDuringHold = 0
  }

  private sendCallAction(callId: string, action: CallAction, confirmed = false): void {
    const idempotencyKey = crypto.randomUUID()
    this.socket.send({
      type: 'call.act',
      callId,
      action,
      idempotencyKey,
      ...(confirmed ? { confirmed: true } : {}),
    })
  }

  private armConfirmation(callId: string, action: TradeAction, detail: string): void {
    this.disarmConfirmation(false)
    this.confirmation = { callId, action, detail, expiresAt: Date.now() + CONFIRM_WINDOW_MS }
    this.confirmationTimer = setTimeout(() => {
      this.confirmationTimer = undefined
      if (this.confirmation?.callId !== callId) return
      this.confirmation = undefined
      if (this.calls[this.currentCallIndex]?.callId === callId) {
        if (this.holdCallId === callId && this.holdIsConfirmation && this.holdTimer) {
          clearInterval(this.holdTimer)
          this.holdTimer = undefined
        }
        this.clearFooterTimer()
        this.footer = 'confirm expired'
        void this.render()
      }
    }, CONFIRM_WINDOW_MS)
  }

  private isConfirmationArmed(callId: string): boolean {
    if (!this.confirmation || this.confirmation.callId !== callId) return false
    if (Date.now() < this.confirmation.expiresAt) return true
    this.disarmConfirmation(true)
    return false
  }

  private disarmConfirmation(showExpired: boolean): boolean {
    const armed = this.confirmation
    if (this.confirmationTimer) clearTimeout(this.confirmationTimer)
    this.confirmationTimer = undefined
    this.confirmation = undefined
    if (!armed || !showExpired) return false
    this.clearFooterTimer()
    this.footer = 'confirm expired'
    return true
  }

  private showCancelledFooter(callId: string | undefined): void {
    this.clearFooterTimer()
    this.footer = 'cancelled'
    this.footerTimer = setTimeout(() => {
      this.footerTimer = undefined
      if (this.footer !== 'cancelled' || this.calls[this.currentCallIndex]?.callId !== callId) return
      const confirmation = this.confirmation
      this.footer = confirmation && confirmation.callId === callId ? confirmation.detail : undefined
      void this.render()
    }, CANCELLED_FOOTER_MS)
  }

  private clearFooterTimer(): void {
    if (this.footerTimer) clearTimeout(this.footerTimer)
    this.footerTimer = undefined
  }

  private startPairing(): void {
    if (!this.pairHeartbeatTimer) {
      this.pairHeartbeatTimer = setInterval(() => {
        if (this.currentScreen !== 'pair') return
        this.socket.sendHello()
        if (!this.pairCode) void this.requestPairCode()
      }, PAIR_HELLO_INTERVAL_MS)
    }
    void this.requestPairCode()
  }

  private async requestPairCode(): Promise<void> {
    if (this.currentScreen !== 'pair' || this.pairRequestInFlight) return
    this.pairRequestInFlight = true
    try {
      const pair = await this.pairing.requestCode()
      if (this.currentScreen !== 'pair') return
      this.pairCode = pair.code
      this.pairBotUsername = pair.botUsername
      this.pairExpiresAt = pair.expiresAt
      this.sessionDetail = 'Waiting for Telegram pairing…'
      this.schedulePairRefresh()
      await this.render()
    } catch (error) {
      if (this.currentScreen === 'pair') {
        this.pairCode = undefined
        this.pairExpiresAt = undefined
        this.sessionDetail = 'Could not get a code. Retrying…'
        await this.render()
      }
      this.onError(error)
    } finally {
      this.pairRequestInFlight = false
    }
  }

  private schedulePairRefresh(): void {
    if (this.pairRefreshTimer) clearTimeout(this.pairRefreshTimer)
    if (this.pairExpiresAt === undefined) return
    const delay = Math.max(0, this.pairExpiresAt - Date.now())
    this.pairRefreshTimer = setTimeout(() => {
      this.pairRefreshTimer = undefined
      if (this.currentScreen !== 'pair') return
      this.pairCode = undefined
      this.pairExpiresAt = undefined
      this.sessionDetail = 'Refreshing pairing code…'
      void this.render()
      void this.requestPairCode()
    }, delay)
  }

  private stopPairing(): void {
    if (this.pairHeartbeatTimer) clearInterval(this.pairHeartbeatTimer)
    if (this.pairRefreshTimer) clearTimeout(this.pairRefreshTimer)
    this.pairHeartbeatTimer = undefined
    this.pairRefreshTimer = undefined
    this.pairCode = undefined
    this.pairExpiresAt = undefined
  }
}

function elapsed(startedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1_000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

function initialRemainingSeconds(call: CallCard): number {
  return Math.min(60, Math.max(0, Math.ceil((call.windowEndsAt - call.saidAt) / 1_000)))
}

function isTradeAction(action: CallAction): action is TradeAction {
  return action === 'paper_yes' || action === 'paper_no'
}
