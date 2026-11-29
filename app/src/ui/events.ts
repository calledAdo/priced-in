import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk'

export type UiEvent =
  | { type: 'click'; selectedIndex?: number }
  | { type: 'doubleClick' }
  | { type: 'longPress' }
  | { type: 'longPressRelease' }
  | { type: 'scrollUp' }
  | { type: 'scrollDown' }
  | { type: 'foregroundEnter' }
  | { type: 'foregroundExit' }
  | { type: 'exit' }
  | { type: 'menu'; itemId: number }

export function toUiEvent(event: EvenHubEvent): UiEvent | undefined {
  if (event.menuItemClickEvent?.itemID !== undefined) return { type: 'menu', itemId: event.menuItemClickEvent.itemID }

  if (event.sysEvent) {
    return fromEventType(event.sysEvent.eventType ?? OsEventTypeList.CLICK_EVENT)
  }
  if (event.listEvent) {
    return fromEventType(event.listEvent.eventType ?? OsEventTypeList.CLICK_EVENT, event.listEvent.currentSelectItemIndex)
  }
  if (event.textEvent) {
    return fromEventType(event.textEvent.eventType ?? OsEventTypeList.CLICK_EVENT)
  }
  return undefined
}

function fromEventType(eventType: OsEventTypeList, selectedIndex?: number): UiEvent | undefined {
  switch (eventType) {
    case OsEventTypeList.CLICK_EVENT:
      return selectedIndex === undefined ? { type: 'click' } : { type: 'click', selectedIndex }
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return { type: 'doubleClick' }
    case OsEventTypeList.LONG_PRESS_EVENT:
      return { type: 'longPress' }
    case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
      return { type: 'longPressRelease' }
    case OsEventTypeList.SCROLL_TOP_EVENT:
      return { type: 'scrollUp' }
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      return { type: 'scrollDown' }
    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      return { type: 'foregroundEnter' }
    case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      return { type: 'foregroundExit' }
    case OsEventTypeList.ABNORMAL_EXIT_EVENT:
    case OsEventTypeList.SYSTEM_EXIT_EVENT:
      return { type: 'exit' }
    default:
      return undefined
  }
}
