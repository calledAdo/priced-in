import { List_ItemEvent, OsEventTypeList, Sys_ItemEvent } from '@evenrealities/even_hub_sdk'
import { describe, expect, it } from 'vitest'
import { toUiEvent } from './events.js'

describe('G2 event normalization', () => {
  it('defaults a present sys envelope with no event type to click', () => {
    expect(toUiEvent({ sysEvent: new Sys_ItemEvent() })).toEqual({ type: 'click' })
  })

  it('does not turn audio or an absent event envelope into a click', () => {
    expect(toUiEvent({})).toBeUndefined()
    expect(toUiEvent({ audioEvent: { audioPcm: new Uint8Array(), source: 'glasses', direction: null, speakerRole: 'unknown' } as never })).toBeUndefined()
  })

  it('keeps list selection and long-press release distinct', () => {
    expect(toUiEvent({ listEvent: new List_ItemEvent({ currentSelectItemIndex: 2 }) })).toEqual({ type: 'click', selectedIndex: 2 })
    expect(toUiEvent({ sysEvent: new Sys_ItemEvent({ eventType: OsEventTypeList.LONG_PRESS_RELEASE_EVENT }) })).toEqual({ type: 'longPressRelease' })
  })
})
