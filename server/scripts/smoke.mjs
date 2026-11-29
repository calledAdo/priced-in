import WebSocket from 'ws'

const baseUrl = process.env.SMOKE_URL ?? 'http://localhost:8787'
const health = await fetch(`${baseUrl}/api/health`).then((response) => response.json())
console.log('health', JSON.stringify(health))

const socket = new WebSocket(baseUrl.replace(/^http/, 'ws') + '/ws')
const timeout = setTimeout(() => {
  console.error('smoke check timed out')
  socket.terminate()
  process.exitCode = 1
}, 15_000)

socket.on('open', () => {
  socket.send(JSON.stringify({ type: 'hello', deviceToken: 'smoke-device', appVersion: '0.1.0' }))
})

socket.on('message', (data) => {
  const message = JSON.parse(data.toString())
  console.log('ws', JSON.stringify(message))
  if (message.type === 'welcome') {
    socket.send(
      JSON.stringify({ type: 'session.start', presetId: 'btc', mode: 'live', broadcastDelayMs: 0 }),
    )
  }
  if (message.type === 'session.state' && (message.status === 'listening' || message.status === 'error')) {
    clearTimeout(timeout)
    socket.close()
  }
})
