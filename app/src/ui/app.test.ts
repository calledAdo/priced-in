import { AudioEvent, MenuItemClickEvent, OsEventTypeList, Sys_ItemEvent } from '@evenrealities/even_hub_sdk'
import type { ClientMsg } from '@pricedin/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSocket } from '../net/socket.js'
import type { PairCode, PairingGateway } from '../net/pairing.js'
import { AppController } from './app.js'
import type { Layout } from './layout.js'
import type { Renderer } from './renderer.js'
import { makeCall } from './test-fixtures.js'

describe('AppController interactions', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_001_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('commits paper NO only after an 800ms hold', async () => {
    const harness = makeHarness()
    await harness.controller.start()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ menuItemClickEvent: new MenuItemClickEvent({ itemID: 2 }) })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(850)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })

    expect(harness.sent.find((message) => message.type === 'call.act')).toMatchObject({
      type: 'call.act',
      callId: 'call-1',
      action: 'paper_no',
    })
    await harness.controller.stop()
  })

  it('batches two simulator PCM frames during setup push-to-talk', async () => {
    const harness = makeHarness()
    await harness.controller.start()
    harness.controller.onServerMessage({
      type: 'welcome',
      paired: true,
      demo: true,
      presets: [{ presetId: 'fed', label: 'Fed', mode: 'replay' }],
    })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await Promise.resolve()
    const pcm = new Uint8Array(3_200)
    harness.controller.onEvenHubEvent({ audioEvent: new AudioEvent({ audioPcm: pcm }) })
    harness.controller.onEvenHubEvent({ audioEvent: new AudioEvent({ audioPcm: pcm }) })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await Promise.resolve()

    expect(harness.sent.map(({ type }) => type)).toEqual(['topic.audio.begin', 'topic.audio.end'])
    expect(harness.audioFrames).toHaveLength(1)
    expect(harness.audioFrames[0]).toHaveLength(6_400)
    expect(harness.audioCalls).toEqual([true, false])
    await harness.controller.stop()
  })

  it('keeps a hold bound to its original call while marking newly arrived calls', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(400)
    harness.controller.onServerMessage({
      type: 'call.new',
      call: {
        ...makeCall(),
        callId: 'call-2',
        market: { ...makeCall().market, marketId: 'market-2' },
      },
    })
    await Promise.resolve()

    expect(textContent(harness.layouts.at(-1), 'cardHeader')).toContain('1/2 · +1 new')
    await vi.advanceTimersByTimeAsync(450)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await Promise.resolve()

    expect(harness.sent.find((message) => message.type === 'call.act')).toMatchObject({ callId: 'call-1', action: 'paper_yes' })
    expect(textContent(harness.layouts.at(-1), 'cardHeader')).toContain('1/2')
    expect(textContent(harness.layouts.at(-1), 'cardHeader')).not.toContain('new')
    await harness.controller.stop()
  })

  it('renders mic levels no more often than every 250ms', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({
      type: 'welcome',
      paired: true,
      demo: false,
      presets: [{ presetId: 'live', label: 'Live topic', mode: 'live' }],
    })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.CLICK_EVENT }) })
    harness.controller.onServerMessage({
      type: 'session.state',
      sessionId: 'session-live',
      status: 'listening',
      topic: 'Live topic',
      candidateCount: 1,
    })
    await Promise.resolve()
    harness.layouts.length = 0

    const pcm = new Uint8Array(3_200)
    for (let index = 0; index < 10; index += 1) {
      harness.controller.onEvenHubEvent({ audioEvent: new AudioEvent({ audioPcm: pcm }) })
      await vi.advanceTimersByTimeAsync(100)
    }

    expect(harness.layouts).toHaveLength(4)
    await harness.controller.stop()
  })

  it('refreshes expired pair codes and resends hello every five seconds', async () => {
    const pairing = new FakePairingGateway([
      { code: '123456', expiresAt: 1_002_000 },
      { code: '654321', expiresAt: 1_012_000 },
    ])
    const harness = makeHarness(pairing)
    harness.controller.onServerMessage({ type: 'welcome', paired: false, demo: false, presets: [] })
    await flushPromises()

    expect(textContent(harness.layouts.at(-1), 'pairCommand')).toBe('Send /pair 123456 to the Priced In? bot')
    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'pairCommand')).toBe('Send /pair 654321 to the Priced In? bot')

    await vi.advanceTimersByTimeAsync(3_000)
    expect(harness.helloCount()).toBe(1)
    await harness.controller.stop()
  })

  it('resets paper side and footer when a new session starts', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ menuItemClickEvent: new MenuItemClickEvent({ itemID: 2 }) })
    harness.controller.onServerMessage({
      type: 'call.receipt',
      callId: 'call-1',
      idempotencyKey: 'action-key',
      status: 'ok',
      detail: 'old receipt',
    })
    harness.controller.onServerMessage({
      type: 'welcome',
      paired: true,
      demo: true,
      presets: [{ presetId: 'fed', label: 'Fed', mode: 'replay' }],
    })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.CLICK_EVENT }) })
    harness.controller.onServerMessage({ type: 'call.new', call: { ...makeCall(), callId: 'new-session-call' } })
    await flushPromises()

    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toContain('paper YES')
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).not.toContain('old receipt')
    await harness.controller.stop()
  })

  it('advances the call countdown from virtual-clock updates and freezes at final', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    expect(textContent(harness.layouts.at(-1), 'cardVerdict')).toContain('60s')

    vi.setSystemTime(1_200_000)
    harness.controller.onServerMessage({
      type: 'call.update',
      callId: 'call-1',
      snapshot: { ...makeCall().snapshot, priceNow: 43 },
    })
    await Promise.resolve()
    expect(textContent(harness.layouts.at(-1), 'cardVerdict')).toContain('59s')

    harness.controller.onServerMessage({
      type: 'call.update',
      callId: 'call-1',
      snapshot: { ...makeCall().snapshot, final: true },
    })
    await Promise.resolve()
    expect(textContent(harness.layouts.at(-1), 'cardVerdict')).toContain('FINAL')
    await harness.controller.stop()
  })

  it('renders related verdicts received on live call updates', async () => {
    const harness = makeHarness()
    const call = makeCall()
    harness.controller.onServerMessage({ type: 'call.new', call })
    harness.controller.onServerMessage({
      type: 'call.update',
      callId: call.callId,
      snapshot: call.snapshot,
      related: [{
        venue: 'hyperliquid', symbol: 'BTC', label: 'BTC-PERP', link: 'related',
        expectedDirection: 'down', priceNow: 97_140,
        snapshot: { ...call.snapshot, priceAtQuote: 0, priceNow: 1, movePts: 1, noisePts: 2, z: 0.1 },
        relation: 'LAGS',
      }],
    })
    await Promise.resolve()

    expect(textContent(harness.layouts.at(-1), 'cardRelated')).toContain('BTC-PERP 97,140 · +0.01% ▶ LAGS')
    await harness.controller.stop()
  })

  it('renders impact lines received after the initial card', async () => {
    const harness = makeHarness()
    const call = { ...makeCall(), impact: 1 }
    harness.controller.onServerMessage({ type: 'call.new', call })
    harness.controller.onServerMessage({
      type: 'call.update',
      callId: call.callId,
      snapshot: call.snapshot,
      impacts: [{
        marketId: 'march', question: 'Will rates be cut by March?', yesTokenId: 'march-yes',
        label: 'Rate cut by March', impact: 0.8, relation: 'second_order', reason: 'Later cut odds',
        snapshot: { ...call.snapshot, priceAtQuote: 58, priceNow: 62, movePts: 4, verdict: 'PARTLY' },
      }],
    })
    await Promise.resolve()

    expect(textContent(harness.layouts.at(-1), 'cardImpact1')).toContain('Rate cut by March +0.8')
    await harness.controller.stop()
  })

  it('shares the card from the first menu item and shows the server detail', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ menuItemClickEvent: new MenuItemClickEvent({ itemID: 1 }) })
    await flushPromises()

    const action = harness.sent.find((message) => message.type === 'call.act')
    expect(action).toMatchObject({ type: 'call.act', callId: 'call-1', action: 'share' })
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('Sharing…')
    if (action?.type !== 'call.act') throw new Error('Expected share action')

    harness.controller.onServerMessage({
      type: 'call.receipt', callId: 'call-1', idempotencyKey: action.idempotencyKey,
      status: 'rejected', detail: 'pair Telegram before sharing',
    })
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('pair Telegram before sharing')
    await harness.controller.stop()
  })

  it('confirms a needs-confirm trade with a second hold and a new key', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(800)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()
    const first = harness.sent.find((message) => message.type === 'call.act')
    if (first?.type !== 'call.act') throw new Error('Expected initial trade action')

    harness.controller.onServerMessage({
      type: 'call.receipt', callId: 'call-1', idempotencyKey: first.idempotencyKey,
      status: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm',
    })
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('unconfirmed claim · hold again to confirm')

    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toContain('hold to CONFIRM')
    await vi.advanceTimersByTimeAsync(800)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()

    const actions = harness.sent.filter((message): message is Extract<ClientMsg, { type: 'call.act' }> => message.type === 'call.act')
    expect(actions).toHaveLength(2)
    expect(actions[1]).toMatchObject({ callId: 'call-1', action: 'paper_yes', confirmed: true })
    expect(actions[1]!.idempotencyKey).not.toBe(first.idempotencyKey)
    await harness.controller.stop()
  })

  it('expires the confirmation window after ten seconds', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(800)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()
    const first = harness.sent.find((message) => message.type === 'call.act')
    if (first?.type !== 'call.act') throw new Error('Expected initial trade action')
    harness.controller.onServerMessage({
      type: 'call.receipt', callId: 'call-1', idempotencyKey: first.idempotencyKey,
      status: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm',
    })

    await vi.advanceTimersByTimeAsync(9_999)
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).not.toBe('confirm expired')
    await vi.advanceTimersByTimeAsync(1)
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('confirm expired')
    expect(harness.sent.filter((message) => message.type === 'call.act')).toHaveLength(1)
    await harness.controller.stop()
  })

  it('disarms confirmation on scroll and shows that it expired', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(800)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()
    const first = harness.sent.find((message) => message.type === 'call.act')
    if (first?.type !== 'call.act') throw new Error('Expected initial trade action')
    harness.controller.onServerMessage({
      type: 'call.receipt', callId: 'call-1', idempotencyKey: first.idempotencyKey,
      status: 'needs_confirm', detail: 'unconfirmed claim · hold again to confirm',
    })

    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.SCROLL_TOP_EVENT }) })
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('confirm expired')

    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(800)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()
    const actions = harness.sent.filter((message): message is Extract<ClientMsg, { type: 'call.act' }> => message.type === 'call.act')
    expect(actions[1]).not.toHaveProperty('confirmed')
    await harness.controller.stop()
  })

  it('shows a brief cancellation when a hold is released early', async () => {
    const harness = makeHarness()
    harness.controller.onServerMessage({ type: 'call.new', call: makeCall() })
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_EVENT }) })
    await vi.advanceTimersByTimeAsync(400)
    harness.controller.onEvenHubEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })
    await flushPromises()
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toBe('cancelled')
    expect(harness.sent.some((message) => message.type === 'call.act')).toBe(false)

    await vi.advanceTimersByTimeAsync(1_500)
    expect(textContent(harness.layouts.at(-1), 'cardFooter')).toContain('HOLD: paper YES')
    await harness.controller.stop()
  })
})

function makeHarness(pairing: PairingGateway = new FakePairingGateway([{ code: '123456', expiresAt: 2_000_000 }])): {
  controller: AppController
  sent: ClientMsg[]
  audioFrames: Uint8Array[]
  audioCalls: boolean[]
  layouts: Layout[]
  helloCount: () => number
} {
  const sent: ClientMsg[] = []
  const audioFrames: Uint8Array[] = []
  const audioCalls: boolean[] = []
  const layouts: Layout[] = []
  let helloCalls = 0
  const socket = {
    send: (message: ClientMsg) => {
      sent.push(message)
      return true
    },
    sendAudio: (frame: Uint8Array) => {
      audioFrames.push(frame)
      return true
    },
    stop: () => undefined,
    reconnectNow: () => undefined,
    sendHello: () => {
      helloCalls += 1
      return true
    },
    findPendingAction: (idempotencyKey: string) => sent.find(
      (message): message is Extract<ClientMsg, { type: 'call.act' }> =>
        message.type === 'call.act' && message.idempotencyKey === idempotencyKey,
    ),
  } as unknown as AppSocket
  const renderer = {
    render: vi.fn(async (layout: Layout) => {
      layouts.push(layout)
    }),
  } as unknown as Renderer
  const bridge = {
    audioControl: async (enabled: boolean) => {
      audioCalls.push(enabled)
      return true
    },
    shutDownPageContainer: async () => true,
  }
  const storage = {
    getItem: () => null,
    setItem: () => undefined,
  } as unknown as Storage
  return {
    controller: new AppController(bridge, renderer, socket, storage, pairing),
    sent,
    audioFrames,
    audioCalls,
    layouts,
    helloCount: () => helloCalls,
  }
}

class FakePairingGateway implements PairingGateway {
  constructor(private readonly responses: PairCode[]) {}

  async requestCode(): Promise<PairCode> {
    const response = this.responses.shift()
    if (!response) throw new Error('No fake pairing response available')
    return response
  }
}

function textContent(layout: Layout | undefined, name: string): string {
  const container = layout?.containers.find((candidate) => candidate.name === name)
  return container?.kind === 'text' ? container.content : ''
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}
