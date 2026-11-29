import { StartUpPageCreateResult } from '@evenrealities/even_hub_sdk'
import { describe, expect, it, vi } from 'vitest'
import { listeningLayout, setupLayout } from './screens.js'
import { Renderer, type PageBridge } from './renderer.js'

describe('Renderer', () => {
  it('creates once, upgrades changed text, and rebuilds layout changes', async () => {
    const bridge = {
      createStartUpPageContainer: vi.fn(async () => StartUpPageCreateResult.success),
      rebuildPageContainer: vi.fn(async () => true),
      textContainerUpgrade: vi.fn<PageBridge['textContainerUpgrade']>(async () => true),
    } satisfies PageBridge
    const renderer = new Renderer(bridge)
    const first = listeningLayout({ topic: 'Fed', elapsed: '00:01', micBar: '─'.repeat(8), transcript: 'one' })
    const changed = listeningLayout({ topic: 'Fed', elapsed: '00:02', micBar: '─'.repeat(8), transcript: 'two' })

    await renderer.render(first)
    await renderer.render(changed)
    await renderer.render(setupLayout([{ presetId: 'fed', label: 'Fed', mode: 'replay' }]))

    expect(bridge.createStartUpPageContainer).toHaveBeenCalledOnce()
    expect(bridge.textContainerUpgrade).toHaveBeenCalledTimes(2)
    expect(bridge.rebuildPageContainer).toHaveBeenCalledOnce()
  })

  it('coalesces in-flight renders so only the latest pending layout reaches a slow bridge', async () => {
    let finishCreate: ((result: StartUpPageCreateResult) => void) | undefined
    const bridge = {
      createStartUpPageContainer: vi.fn(
        () =>
          new Promise<StartUpPageCreateResult>((resolve) => {
            finishCreate = resolve
          }),
      ),
      rebuildPageContainer: vi.fn(async () => true),
      textContainerUpgrade: vi.fn<PageBridge['textContainerUpgrade']>(async () => true),
    } satisfies PageBridge
    const renderer = new Renderer(bridge)
    const first = listeningLayout({ topic: 'Fed', elapsed: '00:01', micBar: '─'.repeat(8), transcript: 'one' })
    const skipped = listeningLayout({ topic: 'Fed', elapsed: '00:02', micBar: `━${'─'.repeat(7)}`, transcript: 'two' })
    const latest = listeningLayout({ topic: 'Fed', elapsed: '00:03', micBar: `━━${'─'.repeat(6)}`, transcript: 'three' })

    const firstRender = renderer.render(first)
    const skippedRender = renderer.render(skipped)
    const latestRender = renderer.render(latest)
    expect(bridge.createStartUpPageContainer).toHaveBeenCalledOnce()
    finishCreate?.(StartUpPageCreateResult.success)
    await Promise.all([firstRender, skippedRender, latestRender])

    const upgrades = bridge.textContainerUpgrade.mock.calls.map(([upgrade]) => String(upgrade.content))
    expect(upgrades).toContain('three')
    expect(upgrades).not.toContain('two')
  })

  it('retries create after a create failure and rebuild after a rebuild failure', async () => {
    const errors: unknown[] = []
    const bridge = {
      createStartUpPageContainer: vi
        .fn<() => Promise<StartUpPageCreateResult>>()
        .mockResolvedValueOnce(StartUpPageCreateResult.invalid)
        .mockResolvedValue(StartUpPageCreateResult.success),
      rebuildPageContainer: vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true),
      textContainerUpgrade: vi.fn(async () => true),
    } satisfies PageBridge
    const renderer = new Renderer(bridge, (error) => errors.push(error))
    const listening = listeningLayout({ topic: 'Fed', elapsed: '00:01', micBar: '─'.repeat(8), transcript: 'one' })
    const setup = setupLayout([{ presetId: 'fed', label: 'Fed', mode: 'replay' }])

    await renderer.render(listening)
    await renderer.render(listening)
    await renderer.render(setup)
    await renderer.render(setup)

    expect(bridge.createStartUpPageContainer).toHaveBeenCalledTimes(2)
    expect(bridge.rebuildPageContainer).toHaveBeenCalledTimes(2)
    expect(bridge.textContainerUpgrade).not.toHaveBeenCalled()
    expect(errors).toHaveLength(2)
  })
})
