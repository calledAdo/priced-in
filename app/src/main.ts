import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { AppSocket, serverWebSocketUrl } from './net/socket.js'
import { HttpPairingGateway } from './net/pairing.js'
import { AppController } from './ui/app.js'
import { Renderer } from './ui/renderer.js'

const APP_VERSION = '0.1.0'
const DEVICE_TOKEN_KEY = 'pricedin.deviceToken'
const serverUrl = import.meta.env.VITE_SERVER_URL || 'http://localhost:8787'

async function main(): Promise<void> {
  const bridge = await waitForEvenAppBridge()
  const renderer = new Renderer(bridge, reportError)
  const deviceToken = getDeviceToken(localStorage)
  let controller: AppController | undefined
  const socket = new AppSocket({
    url: serverWebSocketUrl(serverUrl),
    deviceToken,
    appVersion: APP_VERSION,
    onMessage: (message) => controller?.onServerMessage(message),
    onError: reportError,
  })
  controller = new AppController(bridge, renderer, socket, localStorage, new HttpPairingGateway(serverUrl, deviceToken), reportError)
  bridge.onEvenHubEvent((event) => controller?.onEvenHubEvent(event))
  window.addEventListener('beforeunload', () => {
    void controller?.stop().catch(reportError)
  })
  await controller.start()
  socket.connect()
}

export function getDeviceToken(storage: Pick<Storage, 'getItem' | 'setItem'>): string {
  const existing = storage.getItem(DEVICE_TOKEN_KEY)
  if (existing && existing.length >= 8) return existing
  const token = crypto.randomUUID()
  storage.setItem(DEVICE_TOKEN_KEY, token)
  return token
}

function reportError(error: unknown): void {
  console.error(error instanceof Error ? error.message : error)
}

void main().catch(reportError)
