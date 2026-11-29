import {
  CreateStartUpPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import { layoutSignature, MAX_UPGRADE_TEXT_LENGTH, truncate, validateLayout, type Layout, type TextSpec } from './layout.js'

export type PageBridge = Pick<EvenAppBridge, 'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade'>

export class Renderer {
  private current?: Layout
  private signature?: string
  private pending?: Layout
  private drainPromise?: Promise<void>
  private rebuildRequired = false

  constructor(
    private readonly bridge: PageBridge,
    private readonly onError: (error: unknown) => void = console.error,
  ) {}

  render(layout: Layout): Promise<void> {
    this.pending = layout
    this.drainPromise ??= this.drain()
    return this.drainPromise
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending) {
        const layout = this.pending
        this.pending = undefined
        try {
          await this.renderNow(layout)
        } catch (error) {
          this.onError(error)
        }
      }
    } finally {
      this.drainPromise = undefined
    }
  }

  private async renderNow(layout: Layout): Promise<void> {
    validateLayout(layout)
    const nextSignature = layoutSignature(layout)
    if (!this.current) {
      try {
        const result = await this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer(toPage(layout)))
        if (result !== StartUpPageCreateResult.success) throw new Error(`Failed to create startup page: ${result}`)
        this.rebuildRequired = false
      } catch (error) {
        this.current = undefined
        this.signature = undefined
        this.rebuildRequired = false
        throw error
      }
    } else if (this.rebuildRequired || this.signature !== nextSignature) {
      try {
        const rebuilt = await this.bridge.rebuildPageContainer(new RebuildPageContainer(toPage(layout)))
        if (!rebuilt) throw new Error(`Failed to rebuild page ${layout.key}`)
        this.rebuildRequired = false
      } catch (error) {
        this.rebuildRequired = true
        throw error
      }
    } else {
      await this.upgradeChangedText(this.current, layout)
    }
    this.current = layout
    this.signature = nextSignature
  }

  private async upgradeChangedText(previous: Layout, next: Layout): Promise<void> {
    const previousText = new Map(
      previous.containers.filter((container): container is TextSpec => container.kind === 'text').map((container) => [container.id, container]),
    )
    for (const container of next.containers) {
      if (container.kind !== 'text') continue
      const old = previousText.get(container.id)
      if (old?.content === container.content && old.color === container.color) continue
      const content = truncate(container.content, MAX_UPGRADE_TEXT_LENGTH)
      const upgraded = await this.bridge.textContainerUpgrade(
        new TextContainerUpgrade({
          containerID: container.id,
          containerName: container.name,
          contentOffset: 0,
          contentLength: Array.from(content).length,
          content,
          textColor: container.color,
        }),
      )
      if (!upgraded) throw new Error(`Failed to upgrade text container ${container.name}`)
    }
  }
}

function toPage(layout: Layout): ConstructorParameters<typeof CreateStartUpPageContainer>[0] {
  const textObject: TextContainerProperty[] = []
  const listObject: ListContainerProperty[] = []
  for (const container of layout.containers) {
    const base = {
      containerID: container.id,
      containerName: container.name,
      xPosition: container.x,
      yPosition: container.y,
      width: container.width,
      height: container.height,
      isEventCapture: container.capture ? 1 : 0,
    }
    if (container.kind === 'text') {
      textObject.push(new TextContainerProperty({ ...base, content: container.content, textColor: container.color }))
    } else {
      listObject.push(
        new ListContainerProperty({
          ...base,
          itemContainer: new ListItemContainerProperty({
            itemCount: container.items.length,
            itemWidth: container.width,
            isItemSelectBorderEn: 1,
            itemName: [...container.items],
          }),
        }),
      )
    }
  }
  const menuObject = layout.menu
    ? new MenuContainerProperty({ menuItems: layout.menu.map((item) => new MenuItemProperty({ itemID: item.id, itemName: item.name })) })
    : undefined
  return {
    containerTotalNum: textObject.length + listObject.length,
    textObject,
    listObject,
    menuObject,
  }
}
