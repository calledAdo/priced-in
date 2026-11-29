export const DISPLAY_WIDTH = 576
export const DISPLAY_HEIGHT = 288
export const MAX_TEXT_CONTAINERS = 8
export const MAX_LIST_ITEMS = 20
export const MAX_CREATE_TEXT_LENGTH = 1_000
export const MAX_UPGRADE_TEXT_LENGTH = 2_000

export type TextColor = 0 | 1 | 2 | 3 | 4

interface ContainerBase {
  id: number
  name: string
  x: number
  y: number
  width: number
  height: number
  capture?: boolean
}

export interface TextSpec extends ContainerBase {
  kind: 'text'
  content: string
  color: TextColor
}

export interface ListSpec extends ContainerBase {
  kind: 'list'
  items: readonly string[]
}

export interface MenuItemSpec {
  id: number
  name: string
}

export interface Layout {
  key: string
  containers: readonly (TextSpec | ListSpec)[]
  menu?: readonly MenuItemSpec[]
}

export function truncate(value: string, maxLength: number): string {
  if (maxLength < 1) return ''
  const characters = Array.from(value)
  if (characters.length <= maxLength) return value
  if (maxLength === 1) return '…'
  return `${characters.slice(0, maxLength - 1).join('')}…`
}

export function cleanLine(value: string, maxLength: number): string {
  return truncate(sanitizeLensText(value.replace(/\s+/g, ' ')).trim(), maxLength)
}

const LENS_GLYPHS = new Set(['●', '▶', '→', '±', '·', '…', '━', '─'])

/** Keep text within the printable characters supported by the G2 lens font. */
export function sanitizeLensText(value: string): string {
  return Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    if (character === '\n' || (codePoint >= 0x20 && codePoint <= 0x7e) || LENS_GLYPHS.has(character)) return character
    if (character === '‘' || character === '’') return "'"
    if (character === '“' || character === '”') return '"'
    if (character === '–' || character === '—') return '-'
    if (character === '×') return 'x'
    // The G2 font has no vulgar fractions; the Fed says "3-1/2 to 3-3/4 percent" (seen as "3? to 3?").
    if (character === '½') return '-1/2'
    if (character === '¼') return '-1/4'
    if (character === '¾') return '-3/4'
    return '?'
  }).join('')
}

export function validateLayout(layout: Layout): void {
  if (!layout.key) throw new Error('Layout key is required')
  if (layout.containers.length < 1 || layout.containers.length > MAX_TEXT_CONTAINERS) {
    throw new Error(`A layout needs 1-${MAX_TEXT_CONTAINERS} text/list containers`)
  }
  const captures = layout.containers.filter((container) => container.capture)
  if (captures.length !== 1) throw new Error('A layout must have exactly one capture container')

  const ids = new Set<number>()
  const names = new Set<string>()
  for (const container of layout.containers) {
    if (!Number.isInteger(container.id) || container.id < 1) throw new Error('Container IDs must be positive integers')
    if (ids.has(container.id)) throw new Error(`Duplicate container ID ${container.id}`)
    ids.add(container.id)
    if (!container.name || Array.from(container.name).length > 16) throw new Error('Container names must be 1-16 chars')
    if (names.has(container.name)) throw new Error(`Duplicate container name ${container.name}`)
    names.add(container.name)
    if (
      container.x < 0 ||
      container.y < 0 ||
      container.width < 1 ||
      container.height < 1 ||
      container.x + container.width > DISPLAY_WIDTH ||
      container.y + container.height > DISPLAY_HEIGHT
    ) {
      throw new Error(`Container ${container.name} is outside the ${DISPLAY_WIDTH}x${DISPLAY_HEIGHT} display`)
    }
    if (container.kind === 'text') {
      if (Array.from(container.content).length > MAX_CREATE_TEXT_LENGTH) throw new Error(`${container.name} text is too long`)
      if (container.color < 0 || container.color > 4) throw new Error(`${container.name} has an invalid text color`)
    } else {
      if (container.items.length < 1 || container.items.length > MAX_LIST_ITEMS) throw new Error('Lists need 1-20 items')
      if (container.items.some((item) => Array.from(item).length > 64)) throw new Error('List items must be at most 64 chars')
    }
  }

  if (layout.menu) {
    if (layout.menu.length > 10) throw new Error('Menus may contain at most 10 items')
    const menuIds = new Set<number>()
    for (const item of layout.menu) {
      if (!Number.isInteger(item.id) || item.id < 1 || menuIds.has(item.id)) throw new Error('Menu IDs must be unique positive integers')
      if (new TextEncoder().encode(item.name).length > 32) throw new Error('Menu labels must be at most 32 bytes')
      menuIds.add(item.id)
    }
  }
}

export function layoutSignature(layout: Layout): string {
  validateLayout(layout)
  return JSON.stringify({
    key: layout.key,
    containers: layout.containers.map((container) => ({
      kind: container.kind,
      id: container.id,
      name: container.name,
      x: container.x,
      y: container.y,
      width: container.width,
      height: container.height,
      capture: Boolean(container.capture),
      items: container.kind === 'list' ? container.items : undefined,
    })),
    menu: layout.menu,
  })
}
